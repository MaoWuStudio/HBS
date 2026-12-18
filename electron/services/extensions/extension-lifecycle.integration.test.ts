// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { zipSync, strToU8 } from 'fflate'
import { AGENT_PLUGIN_MANIFEST_PATH, AGENT_PLUGIN_SCHEMA, EXTENSION_MANIFEST_PATH } from '@shared/extensions/extensionContracts'
import { skillSlotsOf } from '@shared/assets/skillCatalog'
import { ExtensionManager, type ExtensionHostRuntimeChange } from './extension-manager'
import { ExtensionDevWatcher } from './extension-dev-watcher'
import { pluginMcpId } from './extension-mcp'
import { extractPackageArchive } from './package-source'

const artifactsParent = path.resolve('.tmp/test-artifacts')

describe('installed product extensions lifecycle', { timeout: 20_000 }, () => {
  const artifacts = path.join(artifactsParent, `extension-manager-${randomUUID()}`)

  async function bundle(name: string, extra: Record<string, unknown> = {}) {
    const source = path.join(artifacts, name)
    await fs.mkdir(path.join(source, '.hbs'), { recursive: true })
    await fs.mkdir(path.join(source, '.codex-plugin'), { recursive: true })
    await fs.mkdir(path.join(source, 'ui'), { recursive: true })
    await fs.mkdir(path.join(source, 'skills', 'hello'), { recursive: true })
    const manifest = {
      schemaVersion: 1, id: `community.${name}`, name: 'Community app', version: '1.0.0',
      authorMetadata: { futureField: 'preserve me' },
      contributes: {
        actions: [{ id: 'open', label: 'Open notes', placement: 'context-bar', command: { type: 'open-app', appId: 'notes' } }],
        apps: [{ id: 'notes', title: 'Notes', entry: 'ui/index.html' }, { id: 'other', title: 'Other', entry: 'ui/index.html' }],
        settings: [{ id: 'greeting', label: 'Greeting', type: 'string', default: 'Hello' }],
        themes: [{ id: 'ink', label: 'Ink', baseTheme: 'eink', tokens: { '--surface-1': '#fff' } }],
      },
      ...extra,
    }
    const manifestText = `${JSON.stringify(manifest, null, 4)}\n`
    const codexManifest = '{"name":"community-notes","mcpServers":".mcp.json","unknownFuture":{"kept":true}}\n'
    await Promise.all([
      fs.writeFile(path.join(source, EXTENSION_MANIFEST_PATH), manifestText),
      fs.writeFile(path.join(source, '.codex-plugin/plugin.json'), codexManifest),
      fs.writeFile(path.join(source, '.mcp.json'), '{"mcpServers":{"notes":{"command":"never-run-this"}}}'),
      fs.writeFile(path.join(source, 'skills/hello/SKILL.md'), '# Hello skill\n'),
      fs.writeFile(path.join(source, 'ui/index.html'), '<!doctype html><html><head><link rel="stylesheet" href="app.css"></head><body><button id="count">0</button><script src="app.js"></script></body></html>'),
      fs.writeFile(path.join(source, 'ui/app.css'), 'body { color: purple; }'),
      fs.writeFile(path.join(source, 'ui/app.js'), 'window.extensionAppLoaded = true'),
      fs.writeFile(path.join(source, 'ui/pixel.png'), Buffer.from([1, 2, 3, 4])),
      fs.writeFile(path.join(source, 'package.json'), '{"scripts":{"postinstall":"never-run-this"}}'),
    ])
    return { source, manifest, manifestText, codexManifest }
  }

  function resourceBase(srcDoc: string): string {
    const base = /<base href="([^"]+)">/u.exec(srcDoc)?.[1]
    if (!base) throw new Error('Missing extension resource base')
    return base
  }

  beforeAll(async () => { await fs.mkdir(artifacts, { recursive: true }) })
  afterAll(async () => {
    if (path.dirname(artifacts) !== artifactsParent) throw new Error('Unexpected test artifact target')
    await fs.rm(artifacts, { recursive: true, force: true })
  })

  it('observes registry replacement, damage and repair from both runtime and management lookups', async () => {
    const root = path.join(artifacts, 'registry-replacement')
    const manager = new ExtensionManager(root)
    expect(manager.readWorkbenchInstallations()).toEqual([])
    const installed = await manager.installDirectory((await bundle('registry-replacement-source')).source)
    const file = path.join(root, 'registry.json')
    const original = await fs.readFile(file, 'utf8')
    const runtime = () => manager.readWorkbenchInstallations()
    expect(runtime()).toMatchObject([{ id: installed.id, enabled: true }])

    const writer = new ExtensionManager(root)
    await writer.setEnabled(installed.id, false)
    expect(runtime()).toMatchObject([{ id: installed.id, enabled: false }])
    expect((await manager.list()).extensions).toMatchObject([{ id: installed.id, enabled: false }])

    await fs.writeFile(file, '{broken')
    await expect(manager.list()).rejects.toMatchObject({ code: 'storage_invalid' })
    expect(runtime).toThrow(expect.objectContaining({ code: 'storage_invalid' }))
    expect(await fs.readFile(file, 'utf8')).toBe('{broken')
    await fs.writeFile(file, '\uFEFF' + original)
    expect(runtime()).toMatchObject([{ id: installed.id, enabled: true }])
    await fs.unlink(file)
    expect(runtime()).toEqual([])
    await fs.writeFile(file, '\uFEFF' + original)
    expect((await manager.list()).extensions).toMatchObject([{ id: installed.id, enabled: true }])
  })

  it('keeps healthy native contributions when a previously ignored widget field contains conflicting bindings', async () => {
    const storage = path.join(artifacts, 'store-legacy-widget')
    const legacy = await bundle('legacy-widget')
    const installed = await new ExtensionManager(storage).installDirectory(legacy.source)
    const registryFile = path.join(storage, 'registry.json')
    const registry = JSON.parse(await fs.readFile(registryFile, 'utf8'))
    const record = registry.installations[0]
    delete record.surfaceProjectionVersion
    const widget = { id: 'old', label: 'Widget', placement: 'activity-bar', stateBinding: { appId: 'notes', stateKey: 'text' } }
    record.manifest.contributes.widgets = [widget, { ...widget, id: 'ambiguous', hostBinding: 'session.context-usage' }]
    await fs.writeFile(registryFile, JSON.stringify(registry))
    const manager = new ExtensionManager(storage)
    const [reopened] = (await manager.list()).extensions
    expect(reopened.id).toBe(installed.id)
    expect(reopened.contributes.widgets).toEqual([widget])
    expect(reopened.diagnostics).toContainEqual(expect.objectContaining({ component: 'widgets:ambiguous', severity: 'error' }))
    expect(JSON.parse(await fs.readFile(registryFile, 'utf8'))).toEqual(registry)
    await manager.setEnabled(installed.id, false)
    expect(JSON.parse(await fs.readFile(registryFile, 'utf8')).installations[0].manifest).toEqual(record.manifest)
  })

  it('loads independent pages and updates the package while preserving a damaged setting', async () => {
    const input = await bundle('independent-settings')
    const root = path.join(artifacts, 'store-independent-settings')
    const manager = new ExtensionManager(root)
    const installed = await manager.installDirectory(input.source)
    const filename = path.join(root, 'data', installed.id, 'settings.json')
    await manager.updateSetting(installed.id, 'greeting', 'Hello')
    const raw = JSON.stringify({ schemaVersion: 1, values: { greeting: { damaged: true }, unknown: 'retained' } })
    await fs.writeFile(filename, raw)
    const reopened = new ExtensionManager(root)
    const current = (await reopened.list()).extensions[0]
    expect(current).toMatchObject({ id: installed.id, diagnostics: [expect.objectContaining({ component: 'settings:greeting', code: 'settings_unreadable' })] })
    expect(current.settings).not.toHaveProperty('greeting')
    expect((await reopened.readAppDocument(installed.id, 'other')).srcDoc).toContain('id="count"')
    await fs.writeFile(path.join(input.source, EXTENSION_MANIFEST_PATH), JSON.stringify({ ...input.manifest, version: '1.1.0' }))
    expect(await reopened.updateDirectory(installed.id, input.source)).toMatchObject({ version: '1.1.0', settings: {} })
    expect(await fs.readFile(filename, 'utf8')).toBe(raw)
  })

  it('preserves damaged and conflicting registry rows while healthy plugins run and save', async () => {
    const goodSource = await bundle('registry-healthy'), badSource = await bundle('registry-damaged'), duplicateSource = await bundle('registry-conflict')
    const root = path.join(artifacts, 'store-damaged-registry')
    const manager = new ExtensionManager(root)
    const good = await manager.installDirectory(goodSource.source)
    const bad = await manager.installDirectory(badSource.source)
    const duplicate = await manager.installDirectory(duplicateSource.source)
    const registryPath = path.join(root, 'registry.json'), stored = JSON.parse(await fs.readFile(registryPath, 'utf8'))
    const damaged = { ...stored.installations[1], installed: { incompatible: true }, future: 'retain' }
    const conflict = { ...stored.installations[2], id: randomUUID(), future: 'claim duplicate package' }
    stored.installations[1] = damaged
    stored.installations.push(conflict)
    await fs.writeFile(registryPath, JSON.stringify(stored))

    const journals = path.join(root, 'package-updates'), packages = path.join(root, 'packages')
    const backup = '.previous-' + randomUUID()
    await fs.mkdir(journals)
    await fs.rename(path.join(packages, bad.id), path.join(packages, backup))
    const journal = {
      schemaVersion: 1, id: bad.id, committed: true, candidate: '.candidate-' + randomUUID(), backup,
      previous: { generation: 1, contentDigest: 'prior' }, next: { generation: 2, contentDigest: 'next' },
    }
    await fs.writeFile(path.join(journals, bad.id + '.json'), JSON.stringify(journal))

    const reopened = new ExtensionManager(root)
    expect(await reopened.list()).toMatchObject({ extensions: [{ id: good.id }], unavailableInstallations: 3 })
    expect((await reopened.readAppDocument(good.id, 'notes')).srcDoc).toContain('id="count"')
    await expect(reopened.readAppDocument(duplicate.id, 'notes')).rejects.toMatchObject({ code: 'not_found' })
    await expect(reopened.installDirectory(badSource.source)).rejects.toMatchObject({ code: 'storage_invalid' })
    await expect(reopened.installDirectory(duplicateSource.source)).rejects.toMatchObject({ code: 'storage_invalid' })
    await reopened.setEnabled(good.id, false)
    const updated = JSON.parse(await fs.readFile(registryPath, 'utf8'))
    expect(updated.installations).toEqual([{ ...stored.installations[0], enabled: false, generation: good.generation! + 1 }, damaged, stored.installations[2], conflict])
    expect(await fs.readFile(path.join(journals, bad.id + '.json'), 'utf8')).toBe(JSON.stringify(journal))
    expect((await fs.stat(path.join(packages, backup))).isDirectory()).toBe(true)
  })

  it.each(['disable', 'uninstall'] as const)('allows reopening after a failed %s and registry repair', async (operation) => {
    const fixture = await bundle(`lifecycle-repair-${operation}`)
    const root = path.join(artifacts, `lifecycle-repair-data-${operation}`)
    const manager = new ExtensionManager(root)
    const installed = await manager.installDirectory(fixture.source)
    const opened = await manager.readAppDocument(installed.id, 'notes')
    const registryPath = path.join(root, 'registry.json'), original = await fs.readFile(registryPath, 'utf8')
    await fs.writeFile(registryPath, JSON.stringify({ ...JSON.parse(original), schemaVersion: 2 }))
    await expect(operation === 'disable' ? manager.setEnabled(installed.id, false) : manager.uninstall(installed.id)).rejects.toMatchObject({ code: 'storage_incompatible' })
    await fs.writeFile(registryPath, original)
    expect((await manager.list()).extensions[0].enabled).toBe(true)
    const reopened = await manager.readAppDocument(installed.id, 'notes')
    expect(reopened.url).not.toBe(opened.url)
    expect(manager.matchesAppDocument(reopened.url, installed.id, 'notes')).toBe(true)
  })

  it('registers a former page slot only for its installed owner and follows enablement and uninstall', async () => {
    const input = await bundle('page-owner', { contributes: { skillSlots: [{ id: 'docs.selection', name: 'Selection', kind: 'ui' }] } })
    const manager = new ExtensionManager(path.join(artifacts, 'store-page-owner'))
    const slots = async () => skillSlotsOf(await manager.listSkillSources())
    expect((await slots()).some((slot) => slot.id === 'docs.selection')).toBe(false)
    const installed = await manager.installDirectory(input.source)
    expect((await slots()).find((slot) => slot.id === 'docs.selection')).toMatchObject({ ownerId: 'extension:community.page-owner', extensionId: installed.id, dead: false })
    await manager.setEnabled(installed.id, false)
    expect((await slots()).find((slot) => slot.id === 'docs.selection')?.dead).toBe(true)
    await manager.setEnabled(installed.id, true)
    expect((await slots()).find((slot) => slot.id === 'docs.selection')?.dead).toBe(false)
    await manager.uninstall(installed.id)
    expect((await slots()).some((slot) => slot.id === 'docs.selection')).toBe(false)
  })

  it('projects declared skill bodies and inherited mounts without exposing them to the app frame', async () => {
    const input = await bundle('declared-skills')
    const body = '---\nname: Narrative skill\nenabled: true\nslots: [files.selection]\ntags: [叙事]\n---\n# Narrative skill\n\n  Complete original body.\r\n'
    const manifest = {
      ...input.manifest,
      contributes: {
        ...input.manifest.contributes,
        skillSlots: [{ id: 'story.narrator', name: '叙事层', kind: 'agent' }],
        skills: [{ id: 'narrative', entry: 'ui/private-skill.md' }, { id: 'unmounted', entry: 'skills/hello/SKILL.md', slots: [], tags: ['协作'] }],
      },
    }
    await fs.writeFile(path.join(input.source, EXTENSION_MANIFEST_PATH), JSON.stringify(manifest))
    await fs.writeFile(path.join(input.source, 'ui/private-skill.md'), body)
    const manager = new ExtensionManager(path.join(artifacts, 'store-declared-skills'))
    const installed = await manager.installDirectory(input.source)
    const { assets, errors } = await manager.listSkillAssets()
    expect(errors).toEqual([])
    expect(assets).toHaveLength(2)
    expect(assets[0]).toMatchObject({ scope: 'system', asset: { id: 'extension:community.declared-skills:narrative', enabled: true, slots: ['files.selection'], tags: ['叙事'], metadata: { body: '# Narrative skill\n\n  Complete original body.\r\n', extensionId: installed.id, extensionEnabled: true } } })
    expect(assets[1].asset.slots).toEqual([])
    expect((await manager.listSkillSources())[0].contributes.skillSlots).toEqual([{ id: 'story.narrator', name: '叙事层', kind: 'agent' }])
    const base = resourceBase((await manager.readAppDocument(installed.id, 'notes')).srcDoc)
    expect((await manager.readResource(new Request(new URL('private-skill.md', base)))).status).toBe(404)
    expect((await manager.readResource(new Request(new URL('app.css', base)))).status).toBe(200)
    await manager.setEnabled(installed.id, false)
    expect((await manager.listSkillAssets()).assets.every((entry) => entry.asset.enabled === false && entry.asset.metadata?.extensionEnabled === false)).toBe(true)
    expect((await manager.listSkillSources())[0].enabled).toBe(false)
    expect(await fs.readFile(path.join(input.source, 'ui/private-skill.md'), 'utf8')).toBe(body)
  })

  it('offers complete v1 controls to opted-in pages only, without exposing arbitrary Host files', async () => {
    const hostUi = path.join(artifacts, 'ui-bundle')
    await fs.mkdir(path.join(hostUi, 'v1'), { recursive: true })
    for (const file of ['controls.css', 'controls.mjs', 'calendar.css', 'private.mjs']) {
      await fs.writeFile(path.join(hostUi, 'v1', file), file)
    }
    const manager = new ExtensionManager(path.join(artifacts, 'store-ui-assets'))
    manager.setPluginUiRoot(hostUi)
    const input = await bundle('plugin-ui', {
      contributes: {
        apps: [
          {
            id: 'notes', title: 'Notes', entry: 'ui/index.html',
            requirements: [
              { capability: 'uiEnvironmentV1', access: 'read' },
              { capability: 'uiInteractionsV1', access: 'request', optional: true },
            ],
          },
          { id: 'other', title: 'Other', entry: 'ui/index.html' },
        ],
      },
    })
    const installed = await manager.installDirectory(input.source)
    const app = await manager.readAppDocument(installed.id, 'notes')
    const other = await manager.readAppDocument(installed.id, 'other')
    expect(app.uiModules).toEqual(['controls'])
    expect(app.capabilities?.uiInteractionsV1).toBe('request')
    expect(other.uiModules).toBeUndefined()
    const fetch = (name: string, url = app.url, method = 'GET') =>
      manager.readResource(new Request(new URL('/__hbs-ui/' + name, url), { method }))
    const script = await fetch('v1/controls.mjs')
    expect(script.headers.get('access-control-allow-origin')).toBe('*')
    expect(script.headers.get('content-type')).toContain('javascript')
    expect(await script.text()).toBe('controls.mjs')
    const style = await fetch('v1/controls.css', app.url, 'HEAD')
    expect(style.headers.get('content-type')).toContain('text/css')
    expect(await style.text()).toBe('')
    expect((await fetch('v1/controls.mjs', other.url)).status).toBe(404)
    for (const name of ['v1/calendar.css', 'v1/private.mjs', 'v2/controls.mjs', 'v1/%2e%2e%2fprivate.mjs']) {
      expect((await fetch(name)).status).toBe(404)
    }
    await manager.setEnabled(installed.id, false)
    expect((await fetch('v1/controls.mjs')).status).toBe(404)
  })

  it('installs an independent directory without imports, preserves bundle bytes, and serves only copied resources', async () => {
    const input = await bundle('independent')
    const storage = path.join(artifacts, 'store-independent')
    const manager = new ExtensionManager(storage)
    const installed = await manager.installDirectory(input.source)
    expect(installed).toMatchObject({
      packageId: input.manifest.id, enabled: true, source: 'local',
      bundledCapabilities: { skills: true, mcp: true },
      settings: { greeting: 'Hello' },
      contributes: { actions: [{ label: 'Open notes' }], themes: [{ baseTheme: 'eink' }] },
    })
    expect((await manager.list()).extensions).toHaveLength(1)
    expect(await fs.readFile(path.join(storage, 'packages', installed.id, EXTENSION_MANIFEST_PATH), 'utf8')).toBe(input.manifestText)
    expect(await fs.readFile(path.join(storage, 'packages', installed.id, '.codex-plugin/plugin.json'), 'utf8')).toBe(input.codexManifest)

    const document = await manager.readAppDocument(installed.id, 'notes')
    const appResponse = await manager.readResource(new Request(document.url))
    expect(appResponse.headers.get('content-security-policy')).toContain('connect-src hbs-extension:')
    expect(await appResponse.text()).toBe(document.srcDoc)
    const base = resourceBase(document.srcDoc)
    expect(document.srcDoc).toContain('Content-Security-Policy')
    expect(document.srcDoc).toContain('connect-src hbs-extension:')
    expect(document.srcDoc).not.toContain(storage)
    await fs.writeFile(path.join(input.source, 'ui/app.js'), 'source changed after install')
    const script = await manager.readResource(new Request(new URL('app.js', base)))
    expect(script.status).toBe(200)
    expect(script.headers.get('content-type')).toContain('text/javascript')
    expect(script.headers.get('access-control-allow-origin')).toBe('*')
    expect(await script.text()).toBe('window.extensionAppLoaded = true')
    expect(await (await manager.readResource(new Request(new URL('app.css', base)))).text()).toBe('body { color: purple; }')
    expect(new Uint8Array(await (await manager.readResource(new Request(new URL('pixel.png', base)))).arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]))
    expect((await manager.readResource(new Request('hbs-extension://not-issued/ui/app.js'))).status).toBe(404)
    const customOrigin = `${new URL(base).protocol}//${new URL(base).host}`
    expect((await manager.readResource(new Request(`${customOrigin}/%2e%2e%2fregistry.json`))).status).toBe(404)
    expect((await manager.readResource(new Request(`${customOrigin}/ui%5c..%5c..%5cregistry.json`))).status).toBe(404)
    expect((await manager.readResource(new Request(new URL('app.js', base), { method: 'POST' }))).status).toBe(405)
  })

  it('retains settings and app-owned JSON across reload, disable, uninstall and reinstall', async () => {
    const input = await bundle('persistence')
    const storage = path.join(artifacts, 'store-persistence')
    let manager = new ExtensionManager(storage)
    const installed = await manager.installDirectory(input.source)
    expect(await manager.readAppState(installed.id, 'notes')).toEqual({ state: {}, updatedAt: null })
    await manager.writeAppState(installed.id, 'notes', { count: 4, nested: [true, null, { note: 'saved' }] })
    await manager.updateSetting(installed.id, 'greeting', 'Hi')
    expect((await manager.readAppState(installed.id, 'other')).state).toEqual({})
    manager = new ExtensionManager(storage)
    expect((await manager.readAppState(installed.id, 'notes')).state).toMatchObject({ count: 4 })
    expect((await manager.list()).extensions[0].settings.greeting).toBe('Hi')
    const before = resourceBase((await manager.readAppDocument(installed.id, 'notes')).srcDoc)
    await manager.setEnabled(installed.id, false)
    expect((await manager.list()).extensions[0].enabled).toBe(false)
    expect((await manager.readResource(new Request(new URL('app.js', before)))).status).toBe(404)
    await expect(manager.readAppDocument(installed.id, 'notes')).rejects.toMatchObject({ code: 'disabled' })
    await manager.setEnabled(installed.id, true)
    const after = resourceBase((await manager.readAppDocument(installed.id, 'notes')).srcDoc)
    expect(after).not.toBe(before)
    const removed = await manager.uninstall(installed.id)
    expect(removed.extensions).toEqual([])
    expect(removed.retained).toMatchObject([{ id: installed.id, hasData: true }])
    expect((await manager.readResource(new Request(new URL('app.js', after)))).status).toBe(404)
    const reinstalled = await manager.installDirectory(input.source)
    expect(reinstalled.id).toBe(installed.id)
    expect(reinstalled.enabled).toBe(true)
    expect(reinstalled.settings.greeting).toBe('Hi')
    expect((await manager.readAppState(installed.id, 'notes')).state).toMatchObject({ count: 4 })
  })

  it('uninstalls an empty package without a retained-data record and remembers the uninstall choice', async () => {
    const input = await bundle('empty-removal'), storage = path.join(artifacts, 'store-empty-removal')
    const manager = new ExtensionManager(storage)
    const installed = await manager.installDirectory(input.source)
    expect(installed.hasData).toBe(false)
    expect(await manager.uninstall(installed.id)).toEqual({ extensions: [] })
    expect(await new ExtensionManager(storage).uninstalledPackageIds()).toContain(installed.packageId)
    expect(await fs.readFile(path.join(input.source, '.hbs/extension.json'), 'utf8')).toBeTruthy()
    const reinstalled = await manager.installDirectory(input.source)
    expect(reinstalled.id).not.toBe(installed.id)
    expect(await manager.uninstalledPackageIds()).not.toContain(installed.packageId)
  })

  it.each([false, true])('clears only owned data during or after uninstall (retain first: %s)', async (retainFirst) => {
    const input = await bundle(`clear-${retainFirst}`), storage = path.join(artifacts, `store-clear-${retainFirst}`)
    const manager = new ExtensionManager(storage), installed = await manager.installDirectory(input.source)
    await manager.writeAppState(installed.id, 'notes', { note: 'User content' })
    await manager.updateSetting(installed.id, 'greeting', 'Saved')
    expect((await manager.list()).extensions[0].hasData).toBe(true)
    await expect(manager.clearData(installed.id)).rejects.toMatchObject({ code: 'unavailable' })
    const removed = await manager.uninstall(installed.id, { keepData: retainFirst, assertCurrent() {} })
    if (retainFirst) {
      expect(removed.retained?.[0]).toMatchObject({ id: installed.id, hasData: true })
      expect(await manager.clearData(installed.id)).toEqual({ extensions: [] })
    } else expect(removed.retained).toBeUndefined()
    await expect(fs.stat(path.join(storage, 'data', installed.id))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await fs.readFile(path.join(input.source, '.hbs/extension.json'), 'utf8')).toBeTruthy()
    const fresh = await manager.installDirectory(input.source)
    expect(fresh.id).not.toBe(installed.id)
    expect(fresh.settings.greeting).not.toBe('Saved')
    expect((await manager.readAppState(fresh.id, 'notes')).state).toEqual({})
  })

  it('retains the record and data when clearing fails, allowing a corrected retry', async () => {
    const input = await bundle('clear-retry'), storage = path.join(artifacts, 'store-clear-retry')
    const manager = new ExtensionManager(storage), installed = await manager.installDirectory(input.source)
    await manager.writeAppState(installed.id, 'notes', { note: 'Preserve on failure' })
    await manager.uninstall(installed.id)
    const remove = vi.spyOn(fs, 'rm').mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }))
    await expect(manager.clearData(installed.id)).rejects.toMatchObject({ code: 'EBUSY' })
    remove.mockRestore()
    expect((await manager.list()).retained?.[0]).toMatchObject({ id: installed.id, hasData: true })
    expect(await manager.clearData(installed.id)).toEqual({ extensions: [] })
  })

  it('rejects undeclared state targets and non-JSON values without changing saved data', async () => {
    const input = await bundle('state-boundary')
    const manager = new ExtensionManager(path.join(artifacts, 'store-state-boundary'))
    const installed = await manager.installDirectory(input.source)
    await manager.writeAppState(installed.id, 'notes', { retained: true })
    await expect(manager.writeAppState(installed.id, '../outside', {})).rejects.toMatchObject({ code: 'not_found' })
    await expect(manager.writeAppState('../outside', 'notes', {})).rejects.toMatchObject({ code: 'not_found' })
    await expect(manager.writeAppState(installed.id, 'notes', { value: Number.NaN })).rejects.toMatchObject({ code: 'invalid_app_state' })
    await expect(manager.writeAppState(installed.id, 'notes', { value: new Date() })).rejects.toMatchObject({ code: 'invalid_app_state' })
    await expect(manager.writeAppState(installed.id, 'notes', { value: new Array(2) })).rejects.toMatchObject({ code: 'invalid_app_state' })
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    await expect(manager.writeAppState(installed.id, 'notes', cyclic)).rejects.toMatchObject({ code: 'invalid_app_state' })
    await expect(manager.updateSetting(installed.id, 'greeting', true)).rejects.toMatchObject({ code: 'invalid_setting' })
    expect((await manager.readAppState(installed.id, 'notes')).state).toEqual({ retained: true })
  })

  it('keeps a failed uninstall disabled and retryable while preserving app data', async () => {
    const input = await bundle('uninstall-retry')
    const manager = new ExtensionManager(path.join(artifacts, 'store-uninstall-retry'))
    const installed = await manager.installDirectory(input.source)
    await manager.writeAppState(installed.id, 'notes', { keep: true })
    const document = await manager.readAppDocument(installed.id, 'notes')
    const removal = vi.spyOn(fs, 'rm').mockRejectedValueOnce(Object.assign(new Error('Package is in use'), { code: 'EBUSY' }))
    try {
      await expect(manager.uninstall(installed.id)).rejects.toMatchObject({ code: 'EBUSY' })
    } finally {
      removal.mockRestore()
    }
    expect((await manager.list()).extensions[0].enabled).toBe(false)
    expect((await manager.readResource(new Request(document.url))).status).toBe(404)
    expect((await manager.uninstall(installed.id)).extensions).toEqual([])
    await manager.installDirectory(input.source)
    expect((await manager.readAppState(installed.id, 'notes')).state).toEqual({ keep: true })
  })

  it('preserves unknown manifest and storage fields, and refuses future versions without overwriting them', async () => {
    const input = await bundle('versions')
    const storage = path.join(artifacts, 'store-versions')
    const manager = new ExtensionManager(storage)
    const installed = await manager.installDirectory(input.source)
    const registryPath = path.join(storage, 'registry.json')
    const registry = JSON.parse(await fs.readFile(registryPath, 'utf8')) as Record<string, unknown> & { installations: Record<string, unknown>[] }
    registry.unknownFuture = { retained: true }
    registry.installations[0].unknownRecordField = ['retained']
    await fs.writeFile(registryPath, JSON.stringify(registry))
    await manager.setEnabled(installed.id, false)
    const rewritten = JSON.parse(await fs.readFile(registryPath, 'utf8')) as typeof registry
    expect(rewritten.unknownFuture).toEqual({ retained: true })
    expect(rewritten.installations[0].unknownRecordField).toEqual(['retained'])
    expect(rewritten.installations[0].manifest).toMatchObject({ authorMetadata: { futureField: 'preserve me' } })
    const unsupported = await bundle('future', { schemaVersion: 2 })
    const before = await fs.readFile(registryPath, 'utf8')
    await expect(manager.installDirectory(unsupported.source)).rejects.toMatchObject({ code: 'unsupported_manifest_version' })
    expect(await fs.readFile(registryPath, 'utf8')).toBe(before)
    expect(await fs.readFile(path.join(unsupported.source, EXTENSION_MANIFEST_PATH), 'utf8')).toBe(unsupported.manifestText)
    expect((await manager.uninstall(installed.id)).retained).toMatchObject([{ id: installed.id, hasData: true }])
    expect(JSON.parse(await fs.readFile(registryPath, 'utf8')).installations[0].unknownRecordField).toEqual(['retained'])
    await manager.clearData(installed.id)
    expect(JSON.parse(await fs.readFile(registryPath, 'utf8'))).toMatchObject({ installations: [], unknownFuture: { retained: true } })
    const futureRegistry = '{"schemaVersion":2,"futureData":{"must":"survive"}}\n'
    await fs.writeFile(registryPath, futureRegistry)
    await expect(manager.setEnabled(installed.id, true)).rejects.toMatchObject({ code: 'storage_incompatible' })
    expect(await fs.readFile(registryPath, 'utf8')).toBe(futureRegistry)
  })

  it('skips unreferenced bundle symlinks and OS junk files while preventing installed resources from escaping their package', async () => {
    const outside = path.join(artifacts, 'outside')
    await fs.mkdir(outside)
    await fs.writeFile(path.join(outside, 'secret.txt'), 'outside contents')
    const unsafe = await bundle('unsafe-links')
    await fs.symlink(outside, path.join(unsafe.source, 'linked'), 'junction')
    await fs.writeFile(path.join(unsafe.source, '.DS_Store'), 'junk')
    const manager = new ExtensionManager(path.join(artifacts, 'store-links'))
    const installed = await manager.installDirectory(unsafe.source)
    expect(installed.diagnostics).toContainEqual(expect.objectContaining({ code: 'skipped_symlink', severity: 'warning' }))
    await expect(fs.stat(path.join(artifacts, 'store-links/packages', installed.id, 'linked'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.stat(path.join(artifacts, 'store-links/packages', installed.id, '.DS_Store'))).rejects.toMatchObject({ code: 'ENOENT' })
    const base = resourceBase((await manager.readAppDocument(installed.id, 'notes')).srcDoc)
    await fs.symlink(outside, path.join(artifacts, 'store-links/packages', installed.id, 'escape'), 'junction')
    expect((await manager.readResource(new Request(new URL('../escape/secret.txt', base)))).status).toBe(404)
  })

  it('allows hard-linked regular files in updates and cleans up a rejected update while retaining the installed package', async () => {
    const root = path.join(artifacts, 'store-hard-link')
    const manager = new ExtensionManager(root)
    const { source } = await bundle('hard-link')
    const installed = await manager.installDirectory(source)
    const outside = path.join(artifacts, 'hard-link-target.txt')
    await fs.writeFile(outside, 'shared hard-linked asset')
    await fs.link(outside, path.join(source, 'ui/hard-link.txt'))

    const updated = await manager.updateDirectory(installed.id, source)
    expect(updated.id).toBe(installed.id)
    expect(await fs.readFile(path.join(root, 'packages', installed.id, 'ui/hard-link.txt'), 'utf8')).toBe('shared hard-linked asset')

    await fs.writeFile(path.join(source, EXTENSION_MANIFEST_PATH), '{broken')
    await expect(manager.updateDirectory(installed.id, source)).rejects.toMatchObject({ code: 'invalid_manifest' })
    expect(await fs.readdir(path.join(root, 'packages'))).toEqual([installed.id])
    expect((await manager.list()).extensions).toMatchObject([{
      id: installed.id,
      contentDigest: updated.contentDigest,
      generation: updated.generation,
    }])
  })

  it('grants each app its public resource directories while keeping capability manifests and declared private resources inaccessible', async () => {
    const input = await bundle('public-resources')
    const manifest = {
      ...input.manifest,
      contributes: {
        ...input.manifest.contributes,
        apps: [
          { id: 'notes', title: 'Notes', entry: 'ui/index.html', resourceRoots: ['shared', 'ui/private-configs'] },
          { id: 'other', title: 'Other', entry: 'other/index.html' },
        ],
      },
    }
    for (const directory of ['shared', 'other', 'ui/private-configs', 'ui/private-skills']) await fs.mkdir(path.join(input.source, directory), { recursive: true })
    await Promise.all([
      fs.writeFile(path.join(input.source, EXTENSION_MANIFEST_PATH), JSON.stringify(manifest)),
      fs.writeFile(path.join(input.source, '.codex-plugin/plugin.json'), JSON.stringify({ name: 'resource-ownership', mcpServers: './ui/private-configs/mcp-creds.json', skills: ['./ui/private-skills'], hooks: './ui/private-hook.json' })),
      fs.writeFile(path.join(input.source, 'shared/data.custom'), 'public custom asset'),
      fs.writeFile(path.join(input.source, 'other/index.html'), '<h1>Other app</h1>'),
      fs.writeFile(path.join(input.source, 'ui/private-configs/mcp-creds.json'), '{"token":"must-stay-with-host"}'),
      fs.writeFile(path.join(input.source, 'ui/private-skills/support.txt'), 'private skill resource'),
      fs.writeFile(path.join(input.source, 'ui/private-hook.json'), '{"secret":"host hook configuration"}'),
    ])
    const storage = path.join(artifacts, 'store-public-resources')
    const manager = new ExtensionManager(storage)
    const installed = await manager.installDirectory(input.source)
    const base = resourceBase((await manager.readAppDocument(installed.id, 'notes')).srcDoc)
    for (const relative of ['../.mcp.json', '../.codex-plugin/plugin.json', '../.hbs/extension.json', '../skills/hello/SKILL.md', 'private-configs/mcp-creds.json', 'private-skills/support.txt', 'private-hook.json', '../other/index.html']) {
      expect((await manager.readResource(new Request(new URL(relative, base)))).status, relative).toBe(404)
    }
    if (process.platform === 'win32') {
      expect((await manager.readResource(new Request(new URL('PRIVATE-CONFIGS/MCP-CREDS.JSON', base)))).status).toBe(404)
    }
    expect(await (await manager.readResource(new Request(new URL('../shared/data.custom', base)))).text()).toBe('public custom asset')
    const other = await manager.readAppDocument(installed.id, 'other')
    expect(new URL(other.url).hostname).not.toBe(new URL(base).hostname)
    expect(manager.allowsAppNavigation((await manager.readAppDocument(installed.id, 'notes')).url, other.url)).toBe(false)

    const registryPath = path.join(storage, 'registry.json')
    const registry = JSON.parse(await fs.readFile(registryPath, 'utf8')) as { installations: Record<string, unknown>[] }
    registry.installations[0].protectedResources = { files: [], directories: [] }
    await fs.writeFile(registryPath, JSON.stringify(registry))
    const restarted = new ExtensionManager(storage)
    const restartedBase = resourceBase((await restarted.readAppDocument(installed.id, 'notes')).srcDoc)
    expect((await restarted.readResource(new Request(new URL('private-configs/mcp-creds.json', restartedBase)))).status).toBe(404)
  })

  it('isolates throwing runtime listeners and corrupt registry entries without wedging MCP reconciliation or crashing list()', async () => {
    const storage = path.join(artifacts, 'store-listener-and-corrupt-isolation')
    const pluginSource = path.join(artifacts, 'mcp-plugin-source')
    await fs.mkdir(path.dirname(path.join(pluginSource, AGENT_PLUGIN_MANIFEST_PATH)), { recursive: true })
    await Promise.all([
      fs.writeFile(path.join(pluginSource, AGENT_PLUGIN_MANIFEST_PATH), JSON.stringify({
        $schema: AGENT_PLUGIN_SCHEMA, name: 'mcp-test-plugin', version: '1.0.0', description: 'MCP test plugin',
      })),
      fs.writeFile(path.join(pluginSource, 'mcp.json'), JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
        mcpServers: { demo: { type: 'streamable-http', url: 'https://example.com/mcp' } },
      })),
    ])

    const manager = new ExtensionManager(storage)
    manager.onMcpComponentsChanged(() => { throw new Error('simulated_mcp_listener_crash') })

    const installed = await manager.installDirectory(pluginSource)
    const mcpAssets = await manager.listMcpAssets()
    expect(mcpAssets.assets).toHaveLength(1)
    const serverId = mcpAssets.assets[0]!.asset.id
    expect(manager.resolveMcpAsset(serverId)).toMatchObject({ asset: expect.objectContaining({ id: serverId }) })

    await manager.setEnabled(installed.id, false)
    await manager.setEnabled(installed.id, true)
    expect(manager.resolveMcpAsset(serverId)).toMatchObject({ asset: expect.objectContaining({ id: serverId }) })

    const registryPath = path.join(storage, 'registry.json')
    const registry = JSON.parse(await fs.readFile(registryPath, 'utf8')) as { installations: Record<string, unknown>[] }
    registry.installations.push({
      id: '00000000-0000-4000-8000-000000000099', installed: true, enabled: true, installedAt: '2026-10-01T00:00:00.000Z',
      manifest: { schemaVersion: 1, id: '', name: '', version: 'bad', contributes: {} },
    })
    await fs.writeFile(registryPath, JSON.stringify(registry))

    const snapshot = await manager.list()
    expect(snapshot.extensions.map((item) => item.id)).toEqual([installed.id])
    expect(snapshot.unavailableInstallations).toBeGreaterThanOrEqual(1)
    expect((await manager.listSkillSources()).map((item) => item.id)).toEqual([installed.id])
  })

  it('cleanly uninstalls plugins with unfilled dynamic MCP URL templates, cleans HostMcpServerOverride, and extracts flat zip subdirectories', async () => {
    const storage = path.join(artifacts, 'store-dynamic-mcp-uninstall')
    const pluginSource = path.join(artifacts, 'dynamic-mcp-plugin-source')
    await fs.mkdir(path.join(pluginSource, '.claude-plugin'), { recursive: true })
    await Promise.all([
      fs.writeFile(path.join(pluginSource, '.claude-plugin', 'plugin.json'), JSON.stringify({
        name: 'dynamic-url-plugin', version: '1.0.0', userConfig: { endpoint: { type: 'string', title: 'Endpoint' } },
      })),
      fs.writeFile(path.join(pluginSource, '.mcp.json'), JSON.stringify({
        mcpServers: {
          remote_api: { type: 'http', url: '${user_config.endpoint}' },
          local_cli: { command: 'npx', args: ['-y', '@example/mcp-cli'] },
        },
      })),
    ])

    const overrides = new Map<string, { url?: string }>()
    const removedAuth: string[] = []
    const manager = new ExtensionManager(storage, {
      has: (_manifestPath, asset) => asset.url === 'https://override.example.com/mcp',
      remove: (_manifestPath, asset) => { removedAuth.push(asset.url ?? '') },
      readOverride: (_manifestPath, serverId) => overrides.get(serverId),
      removeOverride: (_manifestPath, serverId) => { overrides.delete(serverId) },
    })

    const installed = await manager.installDirectory(pluginSource)
    overrides.set(pluginMcpId(installed.id, 'remote_api'), { url: 'https://override.example.com/mcp' })

    const afterUninstall = await manager.uninstall(installed.id, { keepData: false, assertCurrent: () => {} })
    expect(afterUninstall).toEqual({ extensions: [] })
    expect(removedAuth).toEqual(['https://override.example.com/mcp'])
    expect(overrides.size).toBe(0)

    const flatZip = zipSync({
      'README.md': strToU8('# Monorepo root\n'),
      'plugins/demo/.claude-plugin/plugin.json': strToU8(JSON.stringify({ name: 'demo', version: '1.0.0' })),
    })
    const dest = path.join(artifacts, 'flat-subdir-extract')
    const rootOut = await extractPackageArchive(flatZip, dest, { subdirectory: 'plugins/demo' })
    expect(rootOut).toBe(dest)
    const stat = await fs.stat(path.join(rootOut, 'plugins', 'demo', '.claude-plugin', 'plugin.json'))
    expect(stat.isFile()).toBe(true)
  })

  it('enforces minHostVersion compatibility and persists updatePolicy and devAutoReload across updates', async () => {
    const storage = path.join(artifacts, 'store-governance')
    const manager = new ExtensionManager(storage)
    manager.setHostVersion('0.2.0')

    const { source: tooNew } = await bundle('gov-too-new', { minHostVersion: '0.3.0' })
    await expect(manager.installDirectory(tooNew)).rejects.toMatchObject({ code: 'unsupported_manifest_version' })

    const { source: compatible } = await bundle('gov-compatible', { minHostVersion: '0.2.0' })
    const installed = await manager.installDirectory(compatible)
    expect(installed.minHostVersion).toBe('0.2.0')
    expect(installed.devAutoReload).toBe(true)

    const disabledReload = await manager.setUpdatePreferences(installed.id, { updatePolicy: 'auto-compatible', devAutoReload: false })
    expect(disabledReload.updatePolicy).toBe('auto-compatible')
    expect(disabledReload.devAutoReload).toBe(false)

    const manifestPath = path.join(compatible, EXTENSION_MANIFEST_PATH)
    const rawManifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as Record<string, unknown>
    await fs.writeFile(manifestPath, `${JSON.stringify({ ...rawManifest, version: '1.1.0' }, null, 2)}\n`)

    const afterUpdate = await manager.updateDirectory(installed.id, compatible)
    expect(afterUpdate.version).toBe('1.1.0')
    expect(afterUpdate.updatePolicy).toBe('auto-compatible')
    expect(afterUpdate.devAutoReload).toBe(false)

    const reloadedManager = new ExtensionManager(storage)
    const reloadedList = await reloadedManager.list()
    expect(reloadedList.extensions.find((item) => item.id === installed.id)?.devAutoReload).toBe(false)
  })

  it('reconciles offline local-source edits on startup and only hot-reloads ExtensionDevWatcher on byte changes', async () => {
    const storage1 = path.join(artifacts, 'store-dev-watch-startup')
    const { source: offlineSource } = await bundle('dev-watch-startup-demo')
    const manager1 = new ExtensionManager(storage1)
    const installed1 = await manager1.installDirectory(offlineSource)
    await fs.writeFile(path.join(offlineSource, 'ui/app.css'), 'body { color: crimson; }\n')

    const reloaded1: Array<{ id: string; generation?: number }> = []
    const watcher1 = new ExtensionDevWatcher({
      manager: () => manager1,
      debounceMs: 50,
      onReloaded: (ext) => { reloaded1.push({ id: ext.id, generation: ext.generation }) },
    })
    try {
      watcher1.reconcile([installed1])
      const deadline = Date.now() + 2000
      while (reloaded1.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 30))
      expect(reloaded1).toHaveLength(1)
      expect(reloaded1[0]?.generation ?? 0).toBeGreaterThan(installed1.generation ?? 0)
    } finally {
      watcher1.dispose()
    }

    const storage2 = path.join(artifacts, 'store-dev-watch')
    const { source } = await bundle('dev-watch-demo')
    const manager2 = new ExtensionManager(storage2)
    const installed2 = await manager2.installDirectory(source)
    const reloaded2: Array<{ id: string; generation?: number }> = []
    const watcher2 = new ExtensionDevWatcher({
      manager: () => manager2,
      debounceMs: 50,
      onReloaded: (ext) => { reloaded2.push({ id: ext.id, generation: ext.generation }) },
    })
    try {
      watcher2.reconcile([installed2])
      expect(watcher2.watchedExtensionIds).toEqual([installed2.id])
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(reloaded2).toHaveLength(0)

      const cssPath = path.join(source, 'ui/app.css')
      await fs.writeFile(cssPath, await fs.readFile(cssPath, 'utf8'))
      await new Promise((resolve) => setTimeout(resolve, 180))
      expect(reloaded2).toHaveLength(0)

      await fs.writeFile(cssPath, 'body { color: teal; }\n')
      const deadline = Date.now() + 2000
      while (reloaded2.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 40))
      expect(reloaded2).toHaveLength(1)
      expect(reloaded2[0]?.generation ?? 0).toBeGreaterThan(installed2.generation ?? 0)
    } finally {
      watcher2.dispose()
    }
  })

  it('reads package README and projects enabled contributes.docs into Host manual chapters with locale selection', async () => {
    const storage = path.join(artifacts, 'store-docs-contrib')
    const { source } = await bundle('docs-demo', {
      i18n: { 'en-US': { 'docs.guide.title': 'Demo Author Guide' } },
      contributes: {
        docs: [{
          id: 'guide', title: '示例指南', path: 'docs/zh-CN/guide.md',
          locales: { 'zh-CN': 'docs/zh-CN/guide.md', 'en-US': 'docs/en-US/guide.md' },
        }],
      },
    })
    await fs.mkdir(path.join(source, 'docs/zh-CN'), { recursive: true })
    await fs.mkdir(path.join(source, 'docs/en-US'), { recursive: true })
    await fs.writeFile(path.join(source, 'README.md'), '# 示例插件\n\n根目录说明文档。\n')
    await fs.writeFile(path.join(source, 'docs/zh-CN/guide.md'), '# 示例指南\n\n## 快速上手\n中文内容。\n')
    await fs.writeFile(path.join(source, 'docs/en-US/guide.md'), '# Demo Guide\n\n## Quick Start\nEnglish body.\n')

    const manager = new ExtensionManager(storage)
    const installed = await manager.installDirectory(source)
    expect(installed.contributes.docs).toHaveLength(1)

    const readme = await manager.readExtensionDoc(installed.id, { locale: 'zh-CN' })
    expect(readme).toMatchObject({ title: '示例插件', path: 'README.md' })
    expect(readme?.content).toContain('根目录说明文档')

    const enDocs = await manager.listEnabledExtensionManualDocs('en-US')
    expect(enDocs).toHaveLength(1)
    expect(enDocs[0]).toMatchObject({
      path: 'extensions/community.docs-demo/guide.md',
      address: 'hongbaoshu://help/extensions/community.docs-demo/guide.md',
      title: 'Demo Author Guide',
    })
    const enRead = await manager.readExtensionManualDoc('community.docs-demo', 'guide', 'en-US')
    expect(enRead.content).toContain('English body.')
  })

  it('resolves same-token extension assets and minted hbs-media URLs via media-preview:resolve-resource while rejecting foreign tokens and app wrappers', async () => {
    const storage = path.join(artifacts, 'store-media-preview')
    const { source } = await bundle('media-preview-demo', {
      contributes: {
        apps: [{ id: 'gallery', title: 'Gallery', entry: 'ui/index.html', requirements: [{ capability: 'mediaPreviewV1', access: 'read' }] }],
      },
    })
    const sampleBytes = Buffer.from('sample-media-payload')
    await fs.writeFile(path.join(source, 'ui/clip.mp4'), sampleBytes)

    const manager = new ExtensionManager(storage)
    const installed = await manager.installDirectory(source)
    const doc = await manager.readAppDocument(installed.id, 'gallery')
    const token = new URL(doc.url).hostname
    const assetUrl = `hbs-extension://${token}/ui/clip.mp4`

    const minted = await manager.advancedRequest(installed.id, 'gallery', doc.url, {
      type: 'media-preview:resolve-resource', url: assetUrl, mode: 'media-url', displayName: 'clip.mp4',
    }) as { url: string; mimeType: string; byteLength: number }
    expect(minted.url).toMatch(/^hbs-media:\/\/preview\//u)
    expect(minted.mimeType).toBe('video/mp4')
    expect(minted.byteLength).toBe(sampleBytes.byteLength)

    const bytesFromExtension = await manager.advancedRequest(installed.id, 'gallery', doc.url, {
      type: 'media-preview:resolve-resource', url: assetUrl, mode: 'bytes',
    }) as { base64: string; mimeType: string; byteLength: number }
    expect(Buffer.from(bytesFromExtension.base64, 'base64').toString('utf8')).toBe('sample-media-payload')

    const bytesFromMedia = await manager.advancedRequest(installed.id, 'gallery', doc.url, {
      type: 'media-preview:resolve-resource', url: minted.url, mode: 'bytes',
    }) as { base64: string; mimeType: string; byteLength: number }
    expect(Buffer.from(bytesFromMedia.base64, 'base64').toString('utf8')).toBe('sample-media-payload')

    await expect(manager.advancedRequest(installed.id, 'gallery', doc.url, {
      type: 'media-preview:resolve-resource', url: 'hbs-extension://foreign-token/ui/clip.mp4', mode: 'bytes',
    })).rejects.toThrow()
    await expect(manager.advancedRequest(installed.id, 'gallery', doc.url, {
      type: 'media-preview:resolve-resource', url: doc.url, mode: 'bytes',
    })).rejects.toThrow()
  })
})

describe('browser-control package and Host runtime revision lifecycle', () => {
  const source = path.resolve('build/plugins/browser-control')
  let directory: string

  beforeEach(async () => {
    await fs.mkdir(artifactsParent, { recursive: true })
    directory = await fs.mkdtemp(path.join(artifactsParent, 'browser-package-'))
  })

  afterEach(async () => {
    if (path.dirname(directory) === artifactsParent) await fs.rm(directory, { recursive: true, force: true })
  })

  it('removes an empty package on uninstall and creates a new installation when no data or references remain', async () => {
    const owner = new ExtensionManager(path.join(directory, 'extensions'))
    expect(await owner.resolveToolContribution('browserAutomationV1')).toBeNull()
    const installed = await owner.installDirectory(source)
    expect((await owner.listSkillAssets()).assets[0].asset).toMatchObject({ id: 'extension:hbs.browser-control:browser-control', name: '浏览器控制', enabled: true })
    const runtime = await owner.resolveToolContribution('browserAutomationV1')
    expect(runtime?.id).toBe(installed.id)
    expect(await fs.readFile(path.join(runtime!.root, runtime!.tool.definition), 'utf8')).toContain('browser')
    await owner.setEnabled(installed.id, false)
    expect(await owner.resolveToolContribution('browserAutomationV1')).toBeNull()
    expect((await owner.list()).extensions[0].enabled).toBe(false)
    await owner.uninstall(installed.id)
    await expect(fs.stat(runtime!.root)).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await owner.installDirectory(source)).id).not.toBe(installed.id)
  }, 30_000)

  it('projects device declarations with the selected browser settings', async () => {
    const owner = new ExtensionManager(path.join(directory, 'extensions'))
    const installed = await owner.installDirectory(source)
    await owner.updateSetting(installed.id, 'showControlOverlay', false)
    const [full] = (await owner.list()).extensions
    expect(await owner.listControlContributions('browserAutomationV1')).toEqual([{
      id: full.id, enabled: full.enabled, contributes: full.contributes, settings: full.settings,
    }])
    expect((await owner.listControlContributions())[0].settings).toEqual({})
    expect(full.settings.showControlOverlay).toBe(false)
  })

  it('installs a renamed and customized ordinary package without executing its files in Main', async () => {
    const owner = new ExtensionManager(path.join(directory, 'extensions'))
    const changed = path.join(directory, 'changed')
    await fs.cp(source, changed, { recursive: true })
    const manifest = JSON.parse(await fs.readFile(path.join(changed, 'plugin.json'), 'utf8'))
    manifest.name = 'ordinary.browser-tools'
    manifest.extensions['com.hongbaoshu'].contributes.apps[0].resourceRoots = ['.']
    await fs.writeFile(path.join(changed, 'plugin.json'), JSON.stringify(manifest))
    const tool = JSON.parse(await fs.readFile(path.join(changed, 'tools/browser.json'), 'utf8'))
    tool.description = 'My independently installed browser tools'
    await fs.writeFile(path.join(changed, 'tools/browser.json'), JSON.stringify(tool))
    await fs.writeFile(path.join(changed, 'runtime/index.cjs'), 'throw new Error("package code must not run in Main")')
    const installed = await owner.installDirectory(changed)
    const resolved = await owner.resolveToolContribution('browserAutomationV1', installed.id)
    expect(resolved).toMatchObject({ id: installed.id, definition: { description: tool.description }, legacyBrowserProfile: false })
    expect((await owner.listMcpAssets()).assets).toHaveLength(1)
    expect((await owner.listMcpAssets()).assets[0].asset.metadata).toMatchObject({ extensionId: installed.id, extensionPackageId: 'ordinary.browser-tools' })
    const page = await owner.readAppDocument(installed.id, 'activity')
    expect((await owner.readResource(new Request(new URL('/runtime/index.cjs', page.url)))).status).toBe(404)
  }, 30_000)

  it('isolates malformed tool definitions and invalid optional MCP companions while retaining valid package contributions', async () => {
    const owner = new ExtensionManager(path.join(directory, 'extensions'))
    const badDef = path.join(directory, 'bad-definition')
    await fs.cp(source, badDef, { recursive: true })
    await fs.writeFile(path.join(badDef, 'tools/browser.json'), '{"name":"run_command","parameters":{}}')
    const installed = await owner.installDirectory(badDef)
    expect(installed.contributes.tools).toEqual([expect.objectContaining({ capability: 'browserPresentationV1' })])
    expect(installed.contributes.apps).toHaveLength(1)
    expect(installed.diagnostics).toContainEqual(expect.objectContaining({ component: 'tools:browser', severity: 'error' }))
    expect(await owner.resolveToolContribution('browserAutomationV1')).toBeNull()
    expect(await owner.resolveToolContribution('browserPresentationV1')).toMatchObject({ definition: { name: 'present_browser' } })
    expect((await owner.listMcpAssets()).assets).toHaveLength(1)

    const owner2 = new ExtensionManager(path.join(directory, 'extensions-bad-mcp'))
    const badMcp = path.join(directory, 'bad-mcp')
    await fs.cp(source, badMcp, { recursive: true })
    await fs.writeFile(path.join(badMcp, 'mcp.json'), JSON.stringify({ $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json', mcpServers: { headless: { type: 'sse' } } }))
    const installedMcp = await owner2.installDirectory(badMcp)
    expect(installedMcp.contributes.tools).toHaveLength(2)
    expect(installedMcp.diagnostics).toContainEqual(expect.objectContaining({ component: 'tools:browser:mcpServer', code: 'not_found' }))
    const tool = await owner2.resolveToolContribution('browserAutomationV1')
    expect(tool?.definition.name).toBe('browser')
    expect(tool?.mcpServerId).toBeUndefined()
  }, 30_000)

  it('notifies in commit order outside the storage lock and revokes admission before cleanup settles', async () => {
    const owner = new ExtensionManager(path.join(directory, 'extensions'))
    const installed = await owner.installDirectory(source)
    const originalRevision = owner.hostRuntimeRevision
    let release!: () => void
    const cleanup = new Promise<void>((resolve) => { release = resolve })
    let observed!: () => void
    const started = new Promise<void>((resolve) => { observed = resolve })
    const changes: ExtensionHostRuntimeChange[] = []
    owner.onHostRuntimesChanged(async (change) => {
      changes.push(change)
      const snapshot = await owner.list()
      const runtime = await owner.resolveToolContribution('browserAutomationV1')
      expect(snapshot.extensions[0].enabled).toBe(change.runtimes[0].enabled)
      expect(Boolean(runtime)).toBe(change.runtimes[0].enabled)
      expect(Object.isFrozen(change.runtimes[0].tools)).toBe(true)
      if (!change.runtimes[0].enabled) { observed(); await cleanup }
    })
    const disabling = owner.setEnabled(installed.id, false)
    await started
    const enabling = owner.setEnabled(installed.id, true)
    expect(owner.isHostRuntimeRevisionCurrent(originalRevision)).toBe(false)
    expect(owner.isHostRuntimeRevisionCurrent(owner.hostRuntimeRevision)).toBe(false)
    expect((await owner.list()).extensions[0].enabled).toBe(false)
    release()
    await Promise.all([disabling, enabling])
    expect(changes.map((change) => change.revision)).toEqual([originalRevision + 1, originalRevision + 2])
    expect(changes[0].runtimes[0].enabled).toBe(false)
    expect(owner.isHostRuntimeRevisionCurrent(owner.hostRuntimeRevision)).toBe(true)
  }, 30_000)

  it('retains committed package bytes and retries failed runtime cleanup before uninstalling', async () => {
    const owner = new ExtensionManager(path.join(directory, 'extensions'))
    let fail = true
    owner.onHostRuntimesChanged(async () => {
      await owner.list()
      if (fail) throw new Error('runtime cleanup failed')
    })
    await expect(owner.installDirectory(source)).rejects.toThrow('runtime cleanup failed')
    const installed = (await owner.list()).extensions[0]
    const runtime = await owner.resolveToolContribution('browserAutomationV1')
    expect(await fs.readFile(path.join(runtime!.root, runtime!.tool.definition), 'utf8')).toContain('browser')
    expect(owner.isHostRuntimeRevisionCurrent(owner.hostRuntimeRevision)).toBe(false)
    await expect(owner.uninstall(installed.id)).rejects.toThrow('runtime cleanup failed')
    expect((await owner.list()).extensions[0].enabled).toBe(false)
    expect((await fs.stat(runtime!.root)).isDirectory()).toBe(true)
    fail = false
    await owner.uninstall(installed.id)
    expect((await owner.list()).extensions).toEqual([])
    await expect(fs.stat(runtime!.root)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(owner.isHostRuntimeRevisionCurrent(owner.hostRuntimeRevision)).toBe(true)
  }, 30_000)

  it('updates after runtime retirement while preserving user enable choice and separates activation failure from committed content', async () => {
    const owner = new ExtensionManager(path.join(directory, 'extensions'))
    const installed = await owner.installDirectory(source)
    const changes: boolean[] = []
    const unsubscribe = owner.onHostRuntimesChanged(async (change) => {
      changes.push(change.runtimes[0].enabled)
      expect((await owner.list()).extensions[0].enabled).toBe(true)
      expect(Boolean(await owner.resolveToolContribution('browserAutomationV1'))).toBe(change.runtimes[0].enabled)
    })
    const updated = await owner.updateDirectory(installed.id, source)
    expect(updated).toMatchObject({ id: installed.id, enabled: true, generation: installed.generation! + 1 })
    expect(changes).toEqual([false, true])
    expect(owner.isHostRuntimeRevisionCurrent(owner.hostRuntimeRevision)).toBe(true)
    unsubscribe()

    const unsubFail = owner.onHostRuntimesChanged(async (change) => { if (change.runtimes[0].enabled) throw new Error('runtime unavailable') })
    await expect(owner.updateDirectory(installed.id, source)).rejects.toMatchObject({ code: 'unavailable', message: expect.stringContaining('Package content was updated, but its runtime is not ready') })
    expect((await owner.list()).extensions[0]).toMatchObject({ id: installed.id, generation: updated.generation! + 1, enabled: true })
    expect(owner.isHostRuntimeRevisionCurrent(owner.hostRuntimeRevision)).toBe(false)
    unsubFail()
    await owner.setEnabled(installed.id, true)
    expect(owner.isHostRuntimeRevisionCurrent(owner.hostRuntimeRevision)).toBe(true)
    expect(await owner.resolveToolContribution('browserAutomationV1')).not.toBeNull()
  }, 30_000)
})
