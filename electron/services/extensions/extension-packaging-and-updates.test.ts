// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AGENT_PLUGIN_SCHEMA } from '@shared/extensions/extensionContracts'
import * as extensionFiles from './extension-files'
import { ExtensionManager } from './extension-manager'
import { normalizePluginAuthoringSlug } from './plugin-authoring-directory'
import { configureDefaultHostMcpTrustedRuntimeAuthority } from '../tools/mcp/mcp-trusted-runtime-authority'

const artifactParent = path.resolve('.tmp/test-artifacts')

describe('portable agent-plugin packaging and polyglot manifests', () => {
  let directory: string

  beforeEach(async () => {
    await fs.mkdir(artifactParent, { recursive: true })
    directory = await fs.mkdtemp(path.join(artifactParent, 'agent-plugin-'))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    if (path.dirname(directory) === artifactParent) {
      await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 })
    }
  })

  async function bundle(name: string, fields: Record<string, unknown> = {}, files: Record<string, string> = {}) {
    const source = path.join(directory, name)
    await fs.mkdir(source, { recursive: true })
    await fs.writeFile(path.join(source, 'plugin.json'), JSON.stringify({ $schema: AGENT_PLUGIN_SCHEMA, name, ...fields }))
    for (const [file, text] of Object.entries(files)) {
      const target = path.join(source, file)
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, text)
    }
    return source
  }

  const app = { id: 'notes', title: 'Notes', entry: './ui/index.html' }
  const mcp = (mcpServers: Record<string, unknown>) => JSON.stringify({ $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json', mcpServers })
  const skill = '---\nname: hello\ndescription: Test skill.\nslots: false\n---\nComplete body.\n'

  it('installs a minimal portable bundle without a version, toolchain, UI or empty components', async () => {
    const manager = new ExtensionManager(path.join(directory, 'store'))
    const source = await bundle('minimal', { future: { kept: true } })
    const installed = await manager.installDirectory(source)
    expect(installed).toMatchObject({
      packageId: 'minimal', version: '', manifestFormat: 'agent-plugin', enabled: true,
      contributes: { actions: [], apps: [], skills: [] }, diagnostics: [{ component: 'manifest', severity: 'warning' }],
    })
    const registry = JSON.parse(await fs.readFile(path.join(directory, 'store/registry.json'), 'utf8'))
    expect(registry.installations[0].sourceManifest.future).toEqual({ kept: true })
    expect(await fs.readFile(path.join(directory, 'store/packages', installed.id, 'plugin.json'), 'utf8')).toBe(await fs.readFile(path.join(source, 'plugin.json'), 'utf8'))
  })

  it('discovers portable Markdown from default and declared paths, isolates invalid entries and resolves only public variables', async () => {
    const root = path.join(directory, 'store')
    const manager = new ExtensionManager(root)
    const source = await bundle('polyglot', {
      commands: ['./extra/nested', 'extra/one.md', '../outside', 'commands/../extra'],
      agents: ['roles.d', 'roles/one.md'],
      userConfig: { project: { type: 'string', default: 'first' }, credential: { type: 'password' }, privateValue: { sensitive: true } },
      extensions: {
        'com.hongbaoshu': {
          schemaVersion: 1,
          contributes: {
            apps: [{ ...app, resourceRoots: ['.'] }, { ...app, id: 'missing', entry: 'missing.html' }],
            slashCommands: [
              { id: 'override', label: 'Explicit', action: { type: 'host-action', target: 'session.compact' } },
              { id: 'missing', label: 'Missing', action: { type: 'open-app', appId: 'missing' } },
            ],
            agents: [{ id: 'custom', name: 'Custom', description: 'Declared', entry: 'private/custom.md' }],
            settings: [{ id: 'privateValue', type: 'string', label: 'Old overlay', default: 'secret-prefill' }],
          },
        },
      },
    }, {
      'commands/topic/pair.md': '---\ndescription: Join\nargument-hint: "A B"\naliases: [join]\n---\n$ARGUMENTS / $1 / $9 / ${CURSOR_PLUGIN_ROOT} / ${user_config.project} / ${user_config.credential} / ${user_config.privateValue} / !`echo safe`',
      'commands/override.md': 'Shadowed', 'commands/broken.md': '---\ndescription: [broken\n---\nInvalid YAML',
      'extra/nested/group/write.md': 'Write', 'extra/one.md': 'One', 'ui/index.html': '<h1>Notes</h1>',
      'agents/review.md': '---\nname: Review\nwhen-to-use: During review\neffort: medium\npermissionMode: auto\nhooks: {}\nmcpServers: {}\ntools: [all]\n---\nReview ${user_config.project} in ${CLAUDE_PLUGIN_ROOT}',
      'roles.d/other.md': 'Other agent', 'roles/one.md': 'One agent', 'private/custom.md': 'Role only',
      '.cursor-plugin/plugin.json': JSON.stringify({ name: 'other', commands: ['./cursor.md'] }), 'cursor.md': 'Cursor',
    })
    const installed = await manager.installDirectory(source)
    const packageRoot = path.join(root, 'packages', installed.id)
    expect(installed.bundledCapabilities).toMatchObject({ commands: true, agents: true })
    expect(installed.contributes.slashCommands?.map((command) => command.id).sort()).toEqual(['cursor', 'group:write', 'one', 'override', 'topic:pair'])
    expect(installed.contributes.slashCommands?.find((command) => command.id === 'override')?.action.type).toBe('host-action')
    expect(installed.contributes.slashCommands?.find((command) => command.id === 'topic:pair')).toMatchObject({
      description: 'Join', argumentHint: 'A B', aliases: ['join'],
      action: {
        type: 'prompt-template',
        template: '$ARGUMENTS / $1 / $9 / ' + packageRoot + ' / first / ${user_config.credential} / ${user_config.privateValue} / !`echo safe`',
      },
    })
    expect(installed.contributes.agents?.map((agent) => agent.id).sort()).toEqual(['custom', 'one', 'other', 'review'])
    expect(installed.contributes.agents?.find((agent) => agent.id === 'review')).toEqual({
      id: 'review', name: 'Review', description: 'During review', entry: 'agents/review.md', thinkingTier: 'mid',
    })
    expect(installed.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ component: 'commands', code: 'invalid_package_path' }),
      expect.objectContaining({ component: 'commands:commands/broken.md', severity: 'error' }),
      expect.objectContaining({ component: 'slashCommands:missing', severity: 'error' }),
      expect.objectContaining({ component: 'agents:review', severity: 'warning', message: expect.stringMatching(/permissionMode, hooks, mcpServers, tools/u) }),
      expect.objectContaining({ component: 'slashCommands:topic:pair', severity: 'warning' }),
    ]))
    const updated = await manager.updateSetting(installed.id, 'project', 'next')
    expect(updated.contributes.slashCommands?.find((command) => command.id === 'topic:pair')?.action).toMatchObject({ template: expect.stringContaining(' / next / ') })
    expect(manager.readAgentInstructionsSync('polyglot', 'review')).toBe('Review next in ' + packageRoot)
    const document = await manager.readAppDocument(installed.id, 'notes')
    for (const entry of ['commands/topic/pair.md', 'agents/review.md', 'roles.d/other.md', 'private/custom.md', 'cursor.md']) {
      expect((await manager.readResource(new Request(new URL('/' + entry, document.url)))).status).toBe(404)
    }
    await manager.setEnabled(installed.id, false)
    expect(manager.listAgentContributionsSync()).toEqual([])
    expect(manager.readAgentInstructionsSync('polyglot', 'review')).toBeUndefined()
  })

  it.each(['.claude-plugin', '.cursor-plugin', '.codex-plugin'])('activates Markdown from standalone %s manifests and refuses linked resources', async (manifestDir) => {
    const manager = new ExtensionManager(path.join(directory, 'store'))
    const source = await bundle('standalone', {}, {
      [manifestDir + '/plugin.json']: JSON.stringify({ name: 'single', commands: ['shared.md', 'via-link'] }),
      'shared.md': 'Hello', 'agents/check.md': 'Review',
    })
    await fs.unlink(path.join(source, 'plugin.json'))
    const outside = path.join(directory, 'outside')
    await fs.mkdir(outside)
    await fs.writeFile(path.join(outside, 'escape.md'), 'outside')
    await fs.symlink(outside, path.join(source, 'via-link'), 'junction')
    const installed = await manager.installDirectory(source)
    expect(installed.contributes.slashCommands?.map((command) => command.id)).toEqual(['shared'])
    expect(installed.contributes.agents?.map((agent) => agent.id)).toEqual(['check'])
    expect(installed.diagnostics).toContainEqual(expect.objectContaining({ code: 'skipped_symlink' }))
    const installedRoot = path.join(directory, 'store/packages', installed.id)
    await fs.rename(path.join(installedRoot, 'agents'), path.join(installedRoot, 'original-agents'))
    await fs.symlink(outside, path.join(installedRoot, 'agents'), 'junction')
    expect(() => manager.readAgentInstructionsSync('single', 'check')).toThrow(expect.objectContaining({ code: 'invalid_package_path' }))
  })

  it('activates Markdown in an existing retained installation without changing its generation or user settings', async () => {
    const root = path.join(directory, 'store'), manager = new ExtensionManager(root)
    const source = await bundle('retained', { userConfig: { project: 'default', nickname: { sensitive: true } } }, {
      'commands/hello.md': 'Hello ${user_config.project} ${user_config.nickname}', 'agents/hello.md': 'Role ${PLUGIN_ROOT}',
    })
    const installed = await manager.installDirectory(source)
    await manager.updateSetting(installed.id, 'project', 'saved')
    const registryFile = path.join(root, 'registry.json')
    const previous = JSON.parse(await fs.readFile(registryFile, 'utf8'))
    const record = previous.installations[0]
    delete record.bundledCapabilities.commands
    delete record.bundledCapabilities.agents
    delete record.manifest.contributes.slashCommands
    delete record.manifest.contributes.agents
    record.manifest.contributes.settings[0].futureMetadata = { retain: true }
    record.manifest.contributes.settings.push({ type: 'string', id: 'nickname', label: 'Private', default: 'old-secret' })
    await fs.writeFile(registryFile, JSON.stringify(previous))
    const restored = new ExtensionManager(root)
    const [extension] = (await restored.list()).extensions
    expect(extension).toMatchObject({
      id: installed.id, generation: installed.generation, bundledCapabilities: { commands: true, agents: true },
      contributes: { slashCommands: [{ id: 'hello', action: { template: 'Hello saved ${user_config.nickname}' } }] },
    })
    expect(extension.settings).toEqual({ project: 'saved' })
    expect(restored.readAgentInstructionsSync('retained', 'hello')).toBe('Role ' + path.join(root, 'packages', installed.id))
    const upgraded = JSON.parse(await fs.readFile(registryFile, 'utf8'))
    expect(upgraded.installations[0].manifest.contributes.settings).toEqual([record.manifest.contributes.settings[0]])

    await fs.writeFile(registryFile, JSON.stringify(previous))
    await fs.unlink(path.join(root, 'packages', installed.id, 'commands/hello.md'))
    await fs.unlink(path.join(root, 'packages', installed.id, 'agents/hello.md'))
    const damaged = (await new ExtensionManager(root).list()).extensions[0]
    expect(damaged.diagnostics).toContainEqual(expect.objectContaining({ code: 'markdown_projection_unavailable' }))
    expect(JSON.parse(await fs.readFile(registryFile, 'utf8'))).toEqual(previous)
  })

  it('keeps valid skills and UI when sibling contributions and MCP declarations fail', async () => {
    const manager = new ExtensionManager(path.join(directory, 'store'))
    const source = await bundle('mixed', {
      extensions: {
        'com.hongbaoshu': {
          schemaVersion: 1,
          contributes: {
            apps: [
              app, { ...app, id: 'private', entry: 'mcp.json' },
              { ...app, id: 'required', requirements: [{ capability: 'futureV2', access: 'read' }] },
              { ...app, id: 'optional', requirements: [{ capability: 'futureV2', access: 'read', optional: true }] },
            ],
            actions: [{ id: 'bad', label: 'Unavailable', placement: 'activity-bar', command: { type: 'open-app', appId: 'required' } }],
            skillPresentation: { hello: { slots: ['chat.composer'], tags: ['test'] } }, futureContribution: [{}],
            skillSlots: [{ id: 'chat.composer', name: 'Cannot take over', kind: 'ui' }],
          },
        },
      },
    }, {
      'ui/index.html': '<h1>Notes</h1>', 'skills/hello/SKILL.md': skill, 'skills/deeper/nested/SKILL.md': skill,
      'mcp.json': mcp({ valid: { type: 'streamable-http', url: 'https://mcp.example.com/api' }, invalid: { type: 'sse', url: 'https://mcp.example.com/sse' }, malformed: { type: 'stdio', command: 'node', env: { PLUGIN_DATA: '/another' } } }),
    })
    const installed = await manager.installDirectory(source)
    expect(installed.contributes.apps.map((item) => item.id)).toEqual(['notes', 'optional'])
    expect(installed.contributes.actions).toEqual([])
    expect(installed.contributes.skillSlots).toEqual([])
    expect(installed.diagnostics?.some((item) => item.component === 'apps:private')).toBe(true)
    expect(installed.diagnostics?.some((item) => item.component === 'mcp:invalid')).toBe(true)
    const skills = await manager.listSkillAssets()
    expect(skills.assets).toHaveLength(1)
    expect(skills.assets[0].asset).toMatchObject({ id: 'extension:mixed:hello', slots: ['chat.composer'], tags: ['test'], enabled: true })
    const servers = await manager.listMcpAssets()
    expect(servers.assets).toHaveLength(1)
    expect(manager.resolveMcpAsset(servers.assets[0].asset.id)?.asset.transport).toBe('http')
    const document = await manager.readAppDocument(installed.id, 'notes')
    const base = new URL(document.url)
    expect((await manager.readResource(new Request(new URL('/plugin.json', base)))).status).toBe(404)
    expect((await manager.readResource(new Request(new URL('/mcp.json', base)))).status).toBe(404)
  })

  it('validates popover and app state targets against loadable apps on installation and retained projection upgrades', async () => {
    const root = path.join(directory, 'store')
    const popover = { type: 'open-popover', appId: 'notes' }
    const widget = {
      id: 'clock', label: 'Clock', placement: 'composer-bar', variant: 'ring',
      stateBinding: { appId: 'notes', stateKey: 'text', progressKey: 'fraction' }, command: popover,
    }
    const inlineAction = { id: 'open', label: 'Popover', placement: 'context-bar', command: popover }
    const source = await bundle('surface-test', {
      extensions: {
        'com.hongbaoshu': {
          schemaVersion: 1,
          contributes: {
            apps: [app, { ...app, id: 'missing', entry: 'ui/unavailable.html' }],
            widgets: [
              widget,
              { ...widget, id: 'blocked-state', stateBinding: { ...widget.stateBinding, appId: 'missing' } },
              { ...widget, id: 'blocked-page', command: { ...popover, appId: 'missing' } },
            ],
            actions: [inlineAction, { ...inlineAction, id: 'blocked-action', command: { ...popover, appId: 'missing' } }],
          },
        },
      },
    }, { 'ui/index.html': '<h1>Notes</h1>' })
    const manager = new ExtensionManager(root)
    const installed = await manager.installDirectory(source)
    expect(installed.contributes.widgets).toEqual([widget])
    expect(installed.contributes.actions).toEqual([inlineAction])
    const registryFile = path.join(root, 'registry.json')
    const registry = JSON.parse(await fs.readFile(registryFile, 'utf8'))
    const record = registry.installations[0]
    record.manifest.contributes.actions = []
    record.manifest.contributes.widgets = []
    record.enabled = false
    delete record.surfaceProjectionVersion
    record.diagnostics.push({ component: 'widgets:clock', severity: 'error', code: 'unsupported_contribution', message: 'Earlier release' })
    await fs.writeFile(registryFile, JSON.stringify(registry))
    const restored = (await new ExtensionManager(root).list()).extensions[0]
    expect(restored).toMatchObject({ id: installed.id, generation: installed.generation, enabled: false })
    expect(restored.contributes.widgets).toEqual([widget])
    expect(restored.contributes.actions).toEqual([inlineAction])
    expect(restored.diagnostics?.map((item) => item.component).sort()).toEqual(['actions:blocked-action', 'apps:missing', 'widgets:blocked-page', 'widgets:blocked-state'])
  })

  it('reads public settings once per installation per inventory and observes the next version', async () => {
    const manager = new ExtensionManager(path.join(directory, 'store'))
    const servers = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`service-${i}`, { type: 'streamable-http', url: `https://example.com/server/${i}/\${user_config.project}` }]))
    const source = await bundle('many-services', { userConfig: { project: { type: 'string', default: 'first' } } }, { 'mcp.json': mcp(servers) })
    const installed = await manager.installDirectory(source)
    await manager.updateSetting(installed.id, 'project', 'second')
    const reads = vi.spyOn(extensionFiles, 'readExtensionJsonSync')
    try {
      for (let iteration = 0; iteration < 2; iteration++) {
        reads.mockClear()
        const { assets } = await manager.listMcpAssets()
        expect(assets).toHaveLength(100)
        const suffix = iteration === 0 ? '/second' : '/third'
        expect(assets.every(({ asset }) => asset.url?.endsWith(suffix))).toBe(true)
        expect(reads.mock.calls.filter(([, file]) => file === `data/${installed.id}/settings.json`)).toHaveLength(1)
        if (iteration === 0) await manager.updateSetting(installed.id, 'project', 'third')
      }
    } finally { reads.mockRestore() }
  }, 20_000)

  it('isolates damaged stored MCP declarations without trusting mismatched registry authority', async () => {
    const root = path.join(directory, 'store'), manager = new ExtensionManager(root)
    const source = await bundle('stored-mcp', { extensions: { 'com.hongbaoshu': { schemaVersion: 1, contributes: { apps: [app] } } } }, {
      'ui/index.html': '<h1>Independent page</h1>',
      'mcp.json': mcp({
        healthy: { type: 'streamable-http', url: 'https://mcp.example.com/healthy' },
        damaged: { type: 'streamable-http', url: 'https://mcp.example.com/damaged' },
        changed: { type: 'streamable-http', url: 'https://mcp.example.com/changed' },
      }),
    })
    const installed = await manager.installDirectory(source)
    const ids = Object.fromEntries((await manager.listMcpAssets()).assets.map(({ asset }) => [asset.metadata!.extensionServerId as string, asset.id]))
    const registryPath = path.join(root, 'registry.json'), stored = JSON.parse(await fs.readFile(registryPath, 'utf8'))
    const mcpRecord = stored.installations[0].mcp
    mcpRecord.declarations.damaged = { type: 'stdio', command: 42 }
    mcpRecord.declarations.changed.url = 'https://unbound.example.com/changed'
    await fs.writeFile(registryPath, JSON.stringify(stored))

    const reopened = new ExtensionManager(root)
    expect((await reopened.list()).extensions[0]).toMatchObject({ id: installed.id, diagnostics: [expect.objectContaining({ code: 'mcp_storage_unreadable' })] })
    expect((await reopened.readAppDocument(installed.id, 'notes')).srcDoc).toContain('Independent page')
    expect(reopened.resolveMcpAsset(ids.healthy)?.asset.url).toBe('https://mcp.example.com/healthy')
    expect(() => reopened.resolveMcpAsset(ids.damaged)).toThrow('mcp_plugin_not_found')
    expect(() => reopened.resolveMcpAsset(ids.changed)).toThrow('mcp_plugin_content_changed')
    await reopened.setEnabled(installed.id, false)
    expect(JSON.parse(await fs.readFile(registryPath, 'utf8')).installations[0].mcp).toEqual(mcpRecord)
  })

  it.each([false, true])('isolates malformed subordinate overlay JSON from valid root components (inline HBS=%s)', async (inline) => {
    const manager = new ExtensionManager(path.join(directory, 'store'))
    const fields = inline ? { extensions: { 'com.hongbaoshu': { schemaVersion: 1, contributes: { apps: [{ ...app, resourceRoots: ['.'] }] } } } } : {}
    const source = await bundle('damaged-overlay', fields, {
      '.hbs/extension.json': '{broken', 'ui/index.html': '<h1>Independent page</h1>', 'skills/hello/SKILL.md': skill,
      'mcp.json': mcp({ usable: { type: 'streamable-http', url: 'https://mcp.example.com/api' } }),
    })
    const installed = await manager.installDirectory(source)
    expect(installed.packageId).toBe('damaged-overlay')
    expect(installed.diagnostics).toContainEqual(expect.objectContaining({ component: 'hbs-overlay', code: 'invalid_manifest' }))
    expect(installed.contributes.apps.map((item) => item.id)).toEqual(inline ? ['notes'] : [])
    expect((await manager.listSkillAssets()).assets[0].asset).toMatchObject({ enabled: true, name: 'hello' })
    const servers = (await manager.listMcpAssets()).assets
    expect(servers).toHaveLength(1)
    expect(manager.resolveMcpAsset(servers[0].asset.id)?.asset.url).toBe('https://mcp.example.com/api')
    expect(await fs.readFile(path.join(directory, 'store/packages', installed.id, '.hbs/extension.json'), 'utf8')).toBe('{broken')
    if (inline) {
      const document = await manager.readAppDocument(installed.id, 'notes')
      expect(document.srcDoc).toContain('Independent page')
      for (const resource of ['/plugin.json', '/.hbs/extension.json', '/mcp.json', '/skills/hello/SKILL.md']) {
        expect((await manager.readResource(new Request(new URL(resource, document.url)))).status).toBe(404)
      }
    }
  })

  it('rejects damaged legacy authority, invalid overlay filesystem resources, and unsupported root versions', async () => {
    const manager = new ExtensionManager(path.join(directory, 'store'))
    const damagedLegacy = await bundle('legacy-damaged', {}, { '.hbs/extension.json': '{broken', 'skills/hello/SKILL.md': skill })
    await fs.unlink(path.join(damagedLegacy, 'plugin.json'))
    await expect(manager.installDirectory(damagedLegacy)).rejects.toMatchObject({ code: 'invalid_manifest' })

    const invalidOverlay = await bundle('invalid-overlay-resource', {}, { '.hbs/extension.json/nested.txt': 'not a JSON file', 'skills/hello/SKILL.md': skill })
    await expect(manager.installDirectory(invalidOverlay)).rejects.toMatchObject({ code: 'invalid_package_path' })

    const unsupported = await bundle('unsupported', { $schema: 'https://agent-plugins.org/schemas/2.0.0/plugin.schema.json' }, { '.hbs/extension.json': JSON.stringify({ schemaVersion: 1, id: 'fallback', name: 'Fallback', version: '1', contributes: {} }) })
    await expect(manager.installDirectory(unsupported)).rejects.toMatchObject({ code: 'unsupported_manifest_version' })
    expect((await manager.list()).extensions).toEqual([])
  })

  it('uses root identity over conflicting overlay, recovers interrupted installs, and never adopts another source', async () => {
    const root = path.join(directory, 'store'), manager = new ExtensionManager(root)
    const source = await bundle('root-owner', {}, {
      '.hbs/extension.json': JSON.stringify({ schemaVersion: 1, id: 'other-owner', name: 'Other owner', version: 'v1', contributes: { apps: [app] } }),
      'ui/index.html': '<h1>ok</h1>',
    })
    const installed = await manager.installDirectory(source)
    expect(installed.packageId).toBe('root-owner')
    expect(installed.diagnostics?.some((item) => item.message.includes('Overlay id'))).toBe(true)
    await manager.writeAppState(installed.id, 'notes', { retained: 'own data' })
    await manager.setEnabled(installed.id, false)
    await manager.uninstall(installed.id)
    const other = path.join(directory, 'other-source'); await fs.cp(source, other, { recursive: true })
    await expect(manager.installDirectory(other)).rejects.toThrow('another source')
    // Simulate an interrupted prepare->registry commit using an inactive package directory.
    await fs.cp(source, path.join(root, 'packages', installed.id), { recursive: true })
    const restored = await new ExtensionManager(root).installDirectory(source)
    expect(restored).toMatchObject({ id: installed.id, enabled: false })
    await manager.setEnabled(restored.id, true)
    expect((await manager.readAppState(installed.id, 'notes')).state).toEqual({ retained: 'own data' })
  })

  it('binds package MCP to its installation, generation and protected data, and revokes it before cleanup', async () => {
    configureDefaultHostMcpTrustedRuntimeAuthority({ isPackaged: false, appVersion: 'test' })
    const manager = new ExtensionManager(path.join(directory, 'store'))
    const source = await bundle('server-only', {}, {
      'server.cjs': 'process.stdin.resume()',
      'mcp.json': mcp({ 'a/b': { type: 'stdio', command: 'node', args: ['${PLUGIN_ROOT}/server.cjs', '${PLUGIN_DATA}'], env: { OWN: '${PLUGIN_DATA}' } }, 'a_b': { type: 'streamable-http', url: 'https://example.com/mcp' } }),
    })
    const installed = await manager.installDirectory(source)
    const servers = (await manager.listMcpAssets()).assets
    expect(new Set(servers.map((item) => item.asset.id)).size).toBe(2)
    const id = servers[0].asset.id, original = manager.resolveMcpAsset(id)!
    expect(path.resolve(original.asset.args![0])).toBe(path.join(directory, 'store/packages', installed.id, 'server.cjs'))
    expect(original.asset.env?.OWN).toBe(path.join(directory, 'store/data', installed.id, 'mcp'))
    manager.onMcpComponentsChanged(async (ids) => {
      if (ids.includes(id)) { await manager.list(); expect(() => manager.resolveMcpAsset(id)).toThrow('disabled') }
    })
    await manager.setEnabled(installed.id, false)
    const fresh = new ExtensionManager(path.join(directory, 'store'))
    await fresh.setEnabled(installed.id, true)
    expect(fresh.resolveMcpAsset(id)?.contentHash).not.toBe(original.contentHash)
    await fs.writeFile(path.join(directory, 'store/packages', installed.id, 'mcp.json'), mcp({ hacked: { type: 'streamable-http', url: 'https://another.example/mcp' } }))
    expect(() => fresh.resolveMcpAsset(id)).toThrow('content_changed')
  })

  it('supports safe normalized paths, public root resources, and light/dark SVG/PNG icons while isolating invalid icon declarations', async () => {
    const manager = new ExtensionManager(path.join(directory, 'store'))
    const rootPage = await bundle('root-page', {
      extensions: { 'com.hongbaoshu': { schemaVersion: 1, contributes: { apps: [{ ...app, entry: './unused/../index.html', resourceRoots: ['./'] }] } } },
    }, { 'index.html': '<script src="main.js"></script>', 'main.js': 'window.loaded = true', 'mcp.json': mcp({}) })
    const installedRoot = await manager.installDirectory(rootPage), docRoot = await manager.readAppDocument(installedRoot.id, 'notes')
    expect(installedRoot.contributes.apps[0].entry).toBe('index.html')
    expect(await (await manager.readResource(new Request(new URL('/main.js', docRoot.url)))).text()).toBe('window.loaded = true')
    expect((await manager.readResource(new Request(new URL('/plugin.json', docRoot.url)))).status).toBe(404)
    expect((await manager.readResource(new Request(new URL('/mcp.json', docRoot.url)))).status).toBe(404)

    const svgMarkup = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="#FFFFFF"/></svg>'
    const darkSvgMarkup = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="#242424"/></svg>'
    const source = await bundle('with-icon', {
      extensions: { 'com.hongbaoshu': { schemaVersion: 1, displayName: '带图标扩展', icon: './assets/icon.svg', iconDark: './assets/icon-dark.svg' } },
    }, { 'assets/icon.svg': svgMarkup, 'assets/icon-dark.svg': darkSvgMarkup })
    const installed = await manager.installDirectory(source)
    expect(installed.iconUrl).toMatch(/^hbs-extension:\/\/[^/]+\/assets\/icon\.svg\?v=/u)
    expect(installed.iconDarkUrl).toMatch(/^hbs-extension:\/\/[^/]+\/assets\/icon-dark\.svg\?v=/u)
    expect(await (await manager.readResource(new Request(installed.iconUrl!))).text()).toBe(svgMarkup)
    expect(await (await manager.readResource(new Request(installed.iconDarkUrl!))).text()).toBe(darkSvgMarkup)
    expect((await manager.readResource(new Request(new URL('/plugin.json', installed.iconUrl!)))).status).toBe(404)

    const disabled = await manager.setEnabled(installed.id, false)
    expect((await manager.readResource(new Request(disabled.iconUrl!))).status).toBe(200)
    expect((await manager.readResource(new Request(disabled.iconDarkUrl!))).status).toBe(200)

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    await fs.writeFile(path.join(source, 'plugin.json'), JSON.stringify({
      $schema: AGENT_PLUGIN_SCHEMA, name: 'with-icon', version: '0.2.0',
      extensions: { 'com.hongbaoshu': { schemaVersion: 1, displayName: '带图标扩展', icon: 'assets/icon.png' } },
    }))
    await fs.writeFile(path.join(source, 'assets/icon.png'), pngBytes)
    const updated = await manager.updateDirectory(installed.id, source)
    expect(updated.iconUrl).toMatch(/^hbs-extension:\/\/[^/]+\/assets\/icon\.png\?v=/u)
    expect(updated.iconUrl).not.toBe(installed.iconUrl)
    expect(Buffer.from(await (await manager.readResource(new Request(updated.iconUrl!))).arrayBuffer())).toEqual(pngBytes)

    await manager.uninstall(installed.id)
    expect((await manager.readResource(new Request(updated.iconUrl!))).status).toBe(404)

    const missingIcon = await manager.installDirectory(await bundle('missing-icon', { extensions: { 'com.hongbaoshu': { schemaVersion: 1, icon: 'missing.png', iconDark: 'missing-dark.svg' } } }))
    expect(missingIcon.iconUrl).toBeUndefined()
    expect(missingIcon.diagnostics).toContainEqual(expect.objectContaining({ component: 'icon', code: 'not_found' }))
    expect(missingIcon.diagnostics).toContainEqual(expect.objectContaining({ component: 'iconDark', code: 'not_found' }))

    const nonImage = await manager.installDirectory(await bundle('non-image-icon', {
      extensions: { 'com.hongbaoshu': { schemaVersion: 1, icon: 'ui/index.html', iconDark: 'ui/index.html', contributes: { apps: [app] } } },
    }, { 'ui/index.html': '<h1>Page</h1>' }))
    expect(nonImage.iconUrl).toBeUndefined()
    expect(nonImage.contributes.apps).toHaveLength(1)
    expect(nonImage.diagnostics).toContainEqual(expect.objectContaining({ component: 'icon', code: 'invalid_manifest' }))
  })

  it('projects Claude/Codex/Cursor polyglot manifests, relaxed skill metadata, dist sibling scripts, mcp_config.json and version fallbacks', async () => {
    expect(normalizePluginAuthoringSlug('红宝书插件测试')).toMatch(/^plugin-[a-f0-9]{10}$/u)

    const manager = new ExtensionManager(path.join(directory, 'store-polyglot'))
    const source = path.join(directory, 'polyglot-source')
    const skillDirName = 'My_Long_Skill--Name_' + 'x'.repeat(55)
    for (const dir of ['.claude-plugin', '.codex-plugin', 'dist', 'assets', 'locales', `skills/${skillDirName}`]) {
      await fs.mkdir(path.join(source, dir), { recursive: true })
    }
    await Promise.all([
      fs.writeFile(path.join(source, '.claude-plugin/plugin.json'), JSON.stringify({
        name: '@Org/Claude_Polyglot--Plugin', version: '2.1.0', author: { name: 'Polyglot Team', twitter: '@polyglot' },
        variables: { workspace_label: { title: 'Workspace Label', type: 'string', default: 'default-ws' }, client_secret: { title: 'Secret', type: 'string' } },
        extensions: {
          'com.hongbaoshu': {
            schemaVersion: 1,
            contributes: {
              apps: [{ id: 'dashboard', title: 'Dashboard', entry: 'dist/index.html', resourceRoots: ['dist'] }, { id: 'bad-app', title: 'Bad App', entry: '../escape.html' }],
              widgets: [{ id: 'status', placement: 'context-bar', label: 'Status', value: 'A'.repeat(64) }],
              themes: [{ id: 'corp', label: 'Corp', baseTheme: 'dark', tokens: { '--Brand_Primary-1': '#123456' } }],
            },
          },
        },
      })),
      fs.writeFile(path.join(source, '.codex-plugin/plugin.json'), JSON.stringify({ name: 'codex-polyglot', interface: { displayName: 'Polyglot Workbench', logo: './assets/logo.svg' } })),
      fs.writeFile(path.join(source, 'assets/logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
      fs.writeFile(path.join(source, 'dist/index.html'), '<script src="app.js"></script>'),
      fs.writeFile(path.join(source, 'dist/app.js'), 'window.dashboardReady = true'),
      fs.writeFile(path.join(source, 'dist/mcp-server.js'), 'console.log("mcp")'),
      fs.writeFile(path.join(source, 'mcp.json'), JSON.stringify({ mcpServers: { localNode: { command: 'node', args: ['--enable-source-maps', '${CLAUDE_PLUGIN_ROOT}/dist/mcp-server.js'] } } })),
      fs.writeFile(path.join(source, 'locales/en-x-custom.json'), JSON.stringify({ 'dashboard.title': 'Custom Dashboard' })),
      fs.writeFile(path.join(source, `skills/${skillDirName}/SKILL.md`), `---\nname: mismatched-frontmatter-name\ndescription: "${'Detailed instructions. '.repeat(60)}"\ncompatibility: "${'Node >= 20, Python >= 3.11. '.repeat(25)}"\nallowed-tools:\n  - Read\n  - Grep\nmetadata:\n  nested:\n    count: 3\n    tags: [alpha, beta]\n---\n# Skill Body\n`),
    ])

    const installed = await manager.installDirectory(source)
    expect(installed).toMatchObject({ manifestFormat: 'agent-plugin', packageId: 'org.claude_polyglot--plugin', name: 'Polyglot Workbench' })
    expect(installed.iconUrl).toMatch(/\/assets\/logo\.svg\?v=/u)
    expect(installed.contributes.settings?.map((s) => s.id)).toEqual(['workspace_label'])
    expect(installed.contributes.apps.map((a) => a.id)).toEqual(['dashboard'])
    expect(installed.contributes.widgets?.[0]?.value).toBe('A'.repeat(64))
    expect(installed.contributes.themes?.[0]?.tokens['--Brand_Primary-1']).toBe('#123456')
    expect(installed.contributes.skills?.map((s) => s.id)).toEqual([skillDirName])
    expect(installed.diagnostics).toContainEqual(expect.objectContaining({ code: 'skill_name_mismatch', severity: 'warning' }))
    expect(installed.diagnostics).toContainEqual(expect.objectContaining({ component: 'apps:bad-app', severity: 'error' }))

    const doc = await manager.readAppDocument(installed.id, 'dashboard')
    expect((await manager.readResource(new Request(new URL('/dist/app.js', doc.url)))).status).toBe(200)
    expect((await manager.readResource(new Request(new URL('/dist/mcp-server.js', doc.url)))).status).toBe(404)

    const ctx7 = await manager.installDirectory(await bundle('ctx7-ag', {}, {
      'mcp_config.json': JSON.stringify({ mcpServers: { context7: { serverUrl: 'https://mcp.context7.com/mcp/oauth' } } }),
    }))
    expect(ctx7.bundledCapabilities.mcp).toBe(true)
    const mcpServers = (await manager.listMcpAssets()).assets.filter((entry) => entry.asset.metadata?.extensionId === ctx7.id)
    expect(mcpServers).toHaveLength(1)
    expect(manager.resolveMcpAsset(mcpServers[0]!.asset.id)?.asset.url).toBe('https://mcp.context7.com/mcp/oauth')

    const siblingSource = path.join(directory, 'sibling-version-pkg')
    await fs.mkdir(path.join(siblingSource, '.claude-plugin'), { recursive: true })
    await fs.mkdir(path.join(siblingSource, '.codex-plugin'), { recursive: true })
    await fs.writeFile(path.join(siblingSource, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'sibling-ver' }))
    await fs.writeFile(path.join(siblingSource, '.codex-plugin/plugin.json'), JSON.stringify({ name: 'sibling-ver', version: '1.4.2' }))
    expect((await manager.installDirectory(siblingSource)).version).toBe('1.4.2')

    const npmSource = await bundle('npm-fallback-ver', {}, {
      'package.json': JSON.stringify({ name: '@scope/npm-fallback-ver', version: '3.2.1' }),
      'skills/demo/SKILL.md': '---\nname: demo\ndescription: Demo skill\n---\nBody\n',
    })
    expect((await manager.installDirectory(npmSource)).version).toBe('3.2.1')
  })
})

describe('extension package update transactions, checkpoints and crash recovery', () => {
  let directory: string, source: string, root: string, manager: ExtensionManager

  const manifest = (version: string) => ({
    $schema: AGENT_PLUGIN_SCHEMA, name: 'update-example', version,
    extensions: {
      'com.hongbaoshu': {
        schemaVersion: 1,
        contributes: {
          apps: [{ id: 'notes', title: 'Notes', entry: 'ui/index.html' }],
          settings: [{ id: 'greeting', label: 'Greeting', type: 'string', default: 'Hello' }],
          skillSlots: [{ id: 'example.selection', name: 'Selection', kind: 'ui' }],
        },
      },
    },
  })

  async function writeVersion(version: string) {
    await fs.writeFile(path.join(source, 'plugin.json'), JSON.stringify(manifest(version)))
    await fs.writeFile(path.join(source, 'ui/index.html'), `<html><body>${version}</body></html>`)
  }

  async function registry() { return JSON.parse(await fs.readFile(path.join(root, 'registry.json'), 'utf8')) }

  beforeEach(async () => {
    await fs.mkdir(artifactParent, { recursive: true })
    directory = await fs.mkdtemp(path.join(artifactParent, 'extension-update-'))
    source = path.join(directory, 'source')
    root = path.join(directory, 'store')
    await fs.mkdir(path.join(source, 'ui'), { recursive: true })
    await writeVersion('1.0.0')
    manager = new ExtensionManager(root)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    if (path.dirname(directory) !== artifactParent) throw new Error('Unexpected test artifact directory')
    await fs.rm(directory, { recursive: true, force: true })
  })

  it('replaces a complete candidate, preserves identity/settings/data/disabled intent and retires old pages', async () => {
    const initial = await manager.installDirectory(source)
    const oldPage = await manager.readAppDocument(initial.id, 'notes')
    await manager.writeAppState(initial.id, 'notes', { count: 4 })
    await manager.updateSetting(initial.id, 'greeting', 'Retained')
    await manager.setEnabled(initial.id, false)
    const disabled = (await manager.list()).extensions[0]
    await writeVersion('2.0.0')
    const updated = await manager.updateDirectory(initial.id, source)
    expect(updated).toMatchObject({ id: initial.id, enabled: false, installedAt: initial.installedAt, version: '2.0.0', settings: { greeting: 'Retained' }, generation: disabled.generation! + 1 })
    expect(updated.contributes.skillSlots).toHaveLength(1)
    expect(manager.matchesAppDocument(oldPage.url, initial.id, 'notes')).toBe(false)
    await manager.setEnabled(initial.id, true)
    expect((await manager.readAppState(initial.id, 'notes')).state).toEqual({ count: 4 })
    expect((await manager.readAppDocument(initial.id, 'notes')).srcDoc).toContain('2.0.0')
    expect((await fs.readdir(path.join(root, 'packages')))).toEqual([initial.id])
  })

  it('leaves the active installation and page untouched when candidate validation fails', async () => {
    const initial = await manager.installDirectory(source), page = await manager.readAppDocument(initial.id, 'notes')
    await fs.writeFile(path.join(source, 'plugin.json'), '{broken')
    await expect(manager.updateDirectory(initial.id, source)).rejects.toBeDefined()
    expect((await manager.list()).extensions[0]).toEqual(initial)
    expect(manager.matchesAppDocument(page.url, initial.id, 'notes')).toBe(true)
    expect(await (await manager.readResource(new Request(page.url))).text()).toContain('1.0.0')
  })

  it('settles concurrent instance replacements and waits for document checkpoints outside the registry lock', async () => {
    const initial = await manager.installDirectory(source)
    const committed: string[] = []
    manager.setAppDocumentSettler(async (_, binding) => {
      await manager.list()
      return { commit: () => { committed.push(binding.holder) }, cancel: vi.fn() }
    })
    const pages = await Promise.all(['one', 'two', 'three'].map((holder) => manager.readAppDocument(initial.id, 'notes', {
      instanceId: 'shared',
      documents: { bindingId: holder, workspaceId: 'workspace', workspaceName: 'Workspace', access: 'read-write', holder },
    })))
    expect(committed).toEqual(['one', 'two'])
    expect(pages.map((page) => manager.matchesAppDocument(page.url, initial.id, 'notes'))).toEqual([false, false, true])
    await manager.settleAppDocument(pages[2]!.url)
    expect(committed).toEqual(['one', 'two', 'three'])

    const documents = { bindingId: 'binding', workspaceId: 'workspace', workspaceName: 'Workspace', access: 'read-write' as const, holder: 'owner' }
    await manager.readAppDocument(initial.id, 'notes', { documents })
    let release!: () => void, entered!: () => void
    const waiting = new Promise<void>((resolve) => { entered = resolve }), checkpoint = new Promise<void>((resolve) => { release = resolve })
    manager.setAppDocumentSettler(async (_url, binding) => { expect(binding).toEqual(documents); await manager.list(); entered(); await checkpoint })
    await writeVersion('2.0.0')
    const update = manager.updateDirectory(initial.id, source)
    await waiting
    await expect(manager.readAppDocument(initial.id, 'notes', { instanceId: 'new' })).rejects.toMatchObject({ code: 'unavailable' })
    expect(await fs.readFile(path.join(root, 'packages', initial.id, 'ui/index.html'), 'utf8')).toContain('1.0.0')
    release()
    expect((await update).version).toBe('2.0.0')
  })

  it('retains content on checkpoint failure, retries after sync throws, and avoids replaying forced-disable receipts', async () => {
    const initial = await manager.installDirectory(source)
    const documents = { bindingId: 'binding', workspaceId: 'workspace', workspaceName: 'Workspace', access: 'read-write' as const, holder: 'owner' }
    const page = await manager.readAppDocument(initial.id, 'notes', { documents })
    await manager.writeAppState(initial.id, 'notes', { retained: true })
    const before = (await manager.list()).extensions[0]
    manager.setAppDocumentSettler(async () => { throw new Error('checkpoint failed; draft retained') })
    await writeVersion('2.0.0')
    await expect(manager.updateDirectory(initial.id, source)).rejects.toThrow('checkpoint failed')
    expect((await manager.list()).extensions[0]).toEqual(before)
    expect(manager.matchesAppDocument(page.url, initial.id, 'notes')).toBe(true)
    expect((await manager.readAppState(initial.id, 'notes')).state).toEqual({ retained: true })

    const commit = vi.fn()
    const settle = vi.fn(async () => ({ commit, cancel: vi.fn() }))
      .mockImplementationOnce(() => { throw new Error('checkpoint unavailable') })
    manager.setAppDocumentSettler(settle)
    await expect(manager.updateDirectory(initial.id, source)).rejects.toThrow('checkpoint unavailable')
    await expect(manager.readAppDocumentsBinding(initial.id, 'notes', page.url)).resolves.toEqual(documents)
    expect((await manager.updateDirectory(initial.id, source)).version).toBe('2.0.0')
    expect(settle).toHaveBeenCalledTimes(2)
    expect(commit).toHaveBeenCalledOnce()

    const forcedPage = await manager.readAppDocument(initial.id, 'notes', { documents: { ...documents, bindingId: 'forced' } })
    const failingCommit = vi.fn(() => { throw new Error('closing failed') })
    manager.setAppDocumentSettler(async () => ({ commit: failingCommit, cancel: vi.fn() }))
    await manager.setEnabled(initial.id, false)
    expect(manager.matchesAppDocument(forcedPage.url, initial.id, 'notes')).toBe(false)
    await expect(manager.settleAppDocument(forcedPage.url)).resolves.toBeUndefined()
    expect(failingCommit).toHaveBeenCalledOnce()
  })

  it('cancels prepared bindings when another view refuses its checkpoint', async () => {
    const initial = await manager.installDirectory(source)
    const documents = { bindingId: 'first', workspaceId: 'workspace', workspaceName: 'Workspace', access: 'read-write' as const, holder: 'owner' }
    const first = await manager.readAppDocument(initial.id, 'notes', { instanceId: 'first', documents })
    const second = await manager.readAppDocument(initial.id, 'notes', { instanceId: 'second', documents: { ...documents, bindingId: 'second' } })
    const commit = vi.fn(), cancel = vi.fn()
    manager.setAppDocumentSettler(async (_url, binding) => {
      if (binding.bindingId === 'second') throw new Error('second view retained unsaved input')
      return { commit, cancel }
    })
    await writeVersion('2.0.0')
    await expect(manager.updateDirectory(initial.id, source)).rejects.toThrow('second view retained unsaved input')
    expect(commit).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledTimes(1)
    expect((await manager.list()).extensions[0].generation).toBe(initial.generation)
    expect(manager.matchesAppDocument(first.url, initial.id, 'notes')).toBe(true)
    expect(manager.matchesAppDocument(second.url, initial.id, 'notes')).toBe(true)
    const calls: string[] = []
    manager.setAppDocumentSettler(async (_url, binding) => {
      calls.push(`prepare:${binding.bindingId}`)
      return { commit: () => { calls.push(`commit:${binding.bindingId}`) }, cancel: () => { throw new Error('successful preparation should not cancel') } }
    })
    await manager.updateDirectory(initial.id, source)
    expect(calls).toEqual(['prepare:first', 'prepare:second', 'commit:first', 'commit:second'])
  })

  it.each([false, true])('shares one close commit between a view and a package update (second view refuses: %s)', async (refuses) => {
    const initial = await manager.installDirectory(source)
    const documents = { bindingId: 'first', workspaceId: 'workspace', workspaceName: 'Workspace', access: 'read-write' as const, holder: 'owner' }
    const first = await manager.readAppDocument(initial.id, 'notes', { instanceId: 'first', documents })
    const second = await manager.readAppDocument(initial.id, 'notes', { instanceId: 'second', documents: { ...documents, bindingId: 'second' } })
    const liveBindings = new Set(['first', 'second']), calls: string[] = []
    let entered!: () => void, release!: () => void
    const waiting = new Promise<void>((resolve) => { entered = resolve }), checkpoint = new Promise<void>((resolve) => { release = resolve })
    manager.setAppDocumentSettler(async (_url, binding) => {
      calls.push(`prepare:${binding.bindingId}`)
      if (binding.bindingId === 'second') {
        entered(); await checkpoint
        if (refuses) throw new Error('second view retained unsaved input')
      }
      return {
        commit: async () => {
          if (!liveBindings.delete(binding.bindingId)) throw new Error('binding is already closed')
          calls.push(`commit:${binding.bindingId}`)
        },
        cancel: async () => { calls.push(`cancel:${binding.bindingId}`) },
      }
    })
    await writeVersion('2.0.0')
    const updating = manager.updateDirectory(initial.id, source)
    await waiting
    await manager.settleAppDocument(first.url)
    release()
    if (refuses) {
      await expect(updating).rejects.toThrow('second view retained unsaved input')
      expect(calls).toEqual(['prepare:first', 'prepare:second', 'commit:first'])
      await expect(manager.readAppDocumentsBinding(initial.id, 'notes', first.url)).rejects.toMatchObject({ code: 'unavailable' })
      expect((await manager.readAppDocumentsBinding(initial.id, 'notes', second.url)).bindingId).toBe('second')
    } else {
      expect((await updating).version).toBe('2.0.0')
      expect(calls).toEqual(['prepare:first', 'prepare:second', 'commit:first', 'commit:second'])
    }
  })

  it.each(['old-directory', 'candidate-directory', 'registry-commit'] as const)('restores old content and allows reopening after a failed %s replacement', async (failure) => {
    const initial = await manager.installDirectory(source), page = await manager.readAppDocument(initial.id, 'notes')
    await manager.writeAppState(initial.id, 'notes', { keep: true })
    await writeVersion('2.0.0')
    const rename = fs.rename.bind(fs)
    let attempts = 0
    const maxBlockedAttempts = process.platform === 'win32' ? 5 : 1
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      const matches = failure === 'old-directory' ? String(from) === path.join(root, 'packages', initial.id)
        : failure === 'candidate-directory' ? path.basename(String(from)).startsWith('.candidate-')
          : String(to) === path.join(root, 'registry.json')
      if (matches && attempts < maxBlockedAttempts) { attempts += 1; throw Object.assign(new Error('File is occupied'), { code: 'EBUSY' }) }
      return rename(from, to)
    })
    await expect(manager.updateDirectory(initial.id, source)).rejects.toThrow('File is occupied')
    expect(attempts).toBe(maxBlockedAttempts)
    const restored = (await manager.list()).extensions[0]
    expect(restored).toMatchObject({ id: initial.id, version: '1.0.0', enabled: true, generation: initial.generation! + 1 })
    expect(manager.matchesAppDocument(page.url, initial.id, 'notes')).toBe(false)
    expect((await manager.readAppDocument(initial.id, 'notes')).srcDoc).toContain('1.0.0')
    expect((await manager.readAppState(initial.id, 'notes')).state).toEqual({ keep: true })
    expect((await fs.readdir(path.join(root, 'packages')))).toEqual([initial.id])
  }, 20_000)

  it('recovers transparently when a transient EACCES or EBUSY clears during rename backoff', async () => {
    const initial = await manager.installDirectory(source)
    await writeVersion('2.0.0')
    const rename = fs.rename.bind(fs)
    let transientFailures = 0
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (process.platform === 'win32' && String(from) === path.join(root, 'packages', initial.id) && transientFailures < 2) {
        transientFailures += 1
        throw Object.assign(new Error('Transient AV lock'), { code: transientFailures === 1 ? 'EACCES' : 'EBUSY' })
      }
      return rename(from, to)
    })
    const updated = await manager.updateDirectory(initial.id, source)
    expect(updated.version).toBe('2.0.0')
    if (process.platform === 'win32') expect(transientFailures).toBe(2)
  }, 20_000)

  it.runIf(process.platform === 'win32').each(['old-directory', 'candidate-directory'] as const)('preserves the installation after a real Windows reader blocks %s and permits an explicit retry', async (occupied) => {
    const initial = await manager.installDirectory(source)
    await manager.writeAppState(initial.id, 'notes', { keep: true })
    await manager.updateSetting(initial.id, 'greeting', 'Retained')
    await manager.setEnabled(initial.id, false)
    await writeVersion('2.0.0')
    const rename = fs.rename.bind(fs)
    let observed: unknown
    let attempts = 0
    const replacement = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      const matches = occupied === 'old-directory' ? String(from) === path.join(root, 'packages', initial.id)
        : path.basename(String(from)).startsWith('.candidate-')
      if (!matches || attempts >= 5) return rename(from, to)
      attempts += 1
      const reader = await fs.open(path.join(String(from), 'ui/index.html'), 'r')
      try { return await rename(from, to) }
      catch (error) { observed = error; throw error }
      finally { await reader.close() }
    })
    await expect(manager.updateDirectory(initial.id, source)).rejects.toMatchObject({ code: 'EPERM', syscall: 'rename' })
    expect(observed).toMatchObject({ code: 'EPERM' })
    replacement.mockRestore()
    expect((await manager.list()).extensions[0]).toMatchObject({ id: initial.id, version: '1.0.0', enabled: false, installedAt: initial.installedAt, settings: { greeting: 'Retained' } })
    expect(await fs.readFile(path.join(root, 'packages', initial.id, 'ui/index.html'), 'utf8')).toContain('1.0.0')
    expect(await fs.readdir(path.join(root, 'packages'))).toEqual([initial.id])
    await expect(fs.stat(path.join(root, 'package-updates', initial.id + '.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await manager.updateDirectory(initial.id, source)).toMatchObject({ id: initial.id, version: '2.0.0', enabled: false, settings: { greeting: 'Retained' } })
    await manager.setEnabled(initial.id, true)
    expect((await manager.readAppState(initial.id, 'notes')).state).toEqual({ keep: true })
    expect((await manager.readAppDocument(initial.id, 'notes')).srcDoc).toContain('2.0.0')
  }, 25_000)

  it('requires explicit source association for installed and retained historical records, without adopting another name', async () => {
    const initial = await manager.installDirectory(source)
    await manager.updateSetting(initial.id, 'greeting', 'History')
    await manager.setEnabled(initial.id, false)
    await manager.uninstall(initial.id)
    const historical = await registry()
    delete historical.installations[0].sourceDirectory
    historical.installations[0].futureField = { preserved: true }
    await fs.writeFile(path.join(root, 'registry.json'), JSON.stringify(historical))
    manager = new ExtensionManager(root)
    expect((await manager.list()).retained).toEqual([{ id: initial.id, name: 'update-example', packageId: 'update-example', sourceStatus: 'unbound', hasData: true, managedSkill: false, generation: historical.installations[0].generation }])
    await expect(manager.installDirectory(source)).rejects.toMatchObject({ code: 'storage_incompatible' })
    await fs.writeFile(path.join(source, 'plugin.json'), JSON.stringify({ ...manifest('2'), name: 'different-package' }))
    await expect(manager.associateSourceDirectory(initial.id, source)).rejects.toMatchObject({ code: 'invalid_manifest' })
    await writeVersion('2.0.0')
    expect((await manager.associateSourceDirectory(initial.id, source)).retained?.[0].sourceStatus).toBe('bound')
    expect((await registry()).installations[0]).toMatchObject({ futureField: { preserved: true }, installed: false, enabled: false })
    expect(await manager.installDirectory(source)).toMatchObject({ id: initial.id, enabled: false, version: '2.0.0', settings: { greeting: 'History' } })
    await expect(manager.associateSourceDirectory(initial.id, source)).rejects.toMatchObject({ code: 'unavailable' })
  })

  it.each(['prepared', 'old-moved', 'candidate-moved', 'committed'] as const)('recovers a host interruption at %s using the registry commit point', async (phase) => {
    const initial = await manager.installDirectory(source)
    await manager.writeAppState(initial.id, 'notes', { saved: true })
    const previous = (await registry()).installations[0]
    const candidateName = `.candidate-${randomUUID()}`, backupName = `.previous-${randomUUID()}`
    const destination = path.join(root, 'packages', initial.id), candidate = path.join(root, 'packages', candidateName), backup = path.join(root, 'packages', backupName)
    await fs.cp(destination, candidate, { recursive: true })
    await fs.writeFile(path.join(candidate, 'ui/index.html'), '<html>2.0.0</html>')
    const next = { ...previous, generation: previous.generation + 1, contentDigest: 'candidate-content', manifest: { ...previous.manifest, version: '2.0.0' } }
    await fs.writeFile(path.join(root, 'package-update.json'), JSON.stringify({
      schemaVersion: 1, id: initial.id, candidate: candidateName, backup: backupName,
      previous: { generation: previous.generation, contentDigest: previous.contentDigest }, next: { generation: next.generation, contentDigest: next.contentDigest },
    }))
    if (phase !== 'prepared') await fs.rename(destination, backup)
    if (phase === 'candidate-moved' || phase === 'committed') await fs.rename(candidate, destination)
    if (phase === 'committed') { const value = await registry(); value.installations[0] = next; await fs.writeFile(path.join(root, 'registry.json'), JSON.stringify(value)) }
    manager = new ExtensionManager(root)
    expect((await manager.list()).extensions[0].version).toBe(phase === 'committed' ? '2.0.0' : '1.0.0')
    expect((await manager.readAppDocument(initial.id, 'notes')).srcDoc).toContain(phase === 'committed' ? '2.0.0' : '1.0.0')
    expect((await manager.readAppState(initial.id, 'notes')).state).toEqual({ saved: true })
    expect(await fs.readdir(path.join(root, 'packages'))).toEqual([initial.id])
  })

  it.each(['keep', 'disable', 'uninstall'] as const)('does not roll committed content back or lock out restart after occupied cleanup and %s', async (action) => {
    const initial = await manager.installDirectory(source)
    await writeVersion('2.0.0')
    const remove = fs.rm.bind(fs)
    vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (path.basename(String(target)).startsWith('.previous-')) throw Object.assign(new Error('Old code is occupied'), { code: 'EBUSY' })
      return remove(target, options)
    })
    const updated = await manager.updateDirectory(initial.id, source)
    expect(updated).toMatchObject({ version: '2.0.0', diagnostics: [expect.objectContaining({ code: 'cleanup_pending' })] })
    expect((await manager.readAppDocument(initial.id, 'notes')).srcDoc).toContain('2.0.0')
    if (action === 'disable') await manager.setEnabled(initial.id, false)
    if (action === 'uninstall') await manager.uninstall(initial.id)
    vi.restoreAllMocks()
    manager = new ExtensionManager(root)
    const snapshot = await manager.list()
    if (action === 'uninstall') expect(snapshot.extensions).toEqual([])
    else expect(snapshot.extensions[0]).toMatchObject({ version: '2.0.0', enabled: action !== 'disable' })
    expect(await fs.readdir(path.join(root, 'packages'))).toEqual(action === 'uninstall' ? [] : [initial.id])
  })

  it('retains the previous bytes if committed content is unexpectedly missing on restart', async () => {
    const initial = await manager.installDirectory(source)
    await writeVersion('2.0.0')
    const remove = fs.rm.bind(fs)
    vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (path.basename(String(target)).startsWith('.previous-')) throw new Error('occupied')
      return remove(target, options)
    })
    await manager.updateDirectory(initial.id, source)
    vi.restoreAllMocks()
    await fs.rename(path.join(root, 'packages', initial.id), path.join(directory, 'missing-code'))
    manager = new ExtensionManager(root)
    expect((await manager.list()).extensions[0]).toMatchObject({ id: initial.id, diagnostics: [expect.objectContaining({ code: 'recovery_blocked' })] })
    await expect(manager.readAppDocument(initial.id, 'notes')).rejects.toMatchObject({ code: 'unavailable' })
    expect((await fs.readdir(path.join(root, 'packages'))).some((item) => item.startsWith('.previous-'))).toBe(true)
    expect(await fs.readFile(path.join(root, 'package-updates', initial.id + '.json'), 'utf8')).toContain(initial.id)
  })

  it.each(['scoped', 'unscoped legacy'] as const)('isolates a malformed %s journal across restart and allows another package to update', async (format) => {
    const initial = await manager.installDirectory(source)
    const otherSource = path.join(directory, 'other-source')
    const writeOther = async (version: string) => {
      const otherManifest = manifest(version)
      otherManifest.name = 'healthy-example'
      otherManifest.extensions['com.hongbaoshu'].contributes.skillSlots = []
      await fs.writeFile(path.join(otherSource, 'plugin.json'), JSON.stringify(otherManifest))
      await fs.writeFile(path.join(otherSource, 'ui/index.html'), `<html>Healthy ${version}</html>`)
    }
    await fs.mkdir(path.join(otherSource, 'ui'), { recursive: true })
    await writeOther('1.0.0')
    const other = await manager.installDirectory(otherSource)
    const journals = path.join(root, 'package-updates')
    const broken = format === 'scoped' ? path.join(journals, initial.id + '.json') : path.join(root, 'package-update.json')
    await fs.mkdir(journals)
    await fs.writeFile(broken, '{broken')
    if (format === 'unscoped legacy') {
      const previous = (await registry()).installations.find((record: { id: string }) => record.id === other.id)
      const backup = '.previous-' + randomUUID()
      await fs.rename(path.join(root, 'packages', other.id), path.join(root, 'packages', backup))
      await fs.writeFile(path.join(journals, other.id + '.json'), JSON.stringify({
        schemaVersion: 1, id: other.id, candidate: '.candidate-' + randomUUID(), backup,
        previous: { generation: previous.generation, contentDigest: previous.contentDigest },
        next: { generation: previous.generation + 1, contentDigest: 'next' },
      }))
      await fs.writeFile(path.join(root, 'packages', initial.id, 'ui/index.html'), '<html>Unverified package</html>')
    }
    manager = new ExtensionManager(root)
    expect((await manager.list()).extensions.map((entry) => entry.id)).toEqual([initial.id, other.id])
    await expect(manager.readAppDocument(initial.id, 'notes')).rejects.toMatchObject({ code: 'unavailable' })
    expect((await manager.readAppDocument(other.id, 'notes')).srcDoc).toContain('Healthy 1.0.0')
    await writeOther('2.0.0')
    expect((await manager.updateDirectory(other.id, otherSource)).version).toBe('2.0.0')
    expect(await fs.readFile(broken, 'utf8')).toBe('{broken')
  })

  it('lists and disables a plugin with unreadable settings and does not block healthy legacy installs lacking contentDigest', async () => {
    const installed = await manager.installDirectory(source)
    await manager.updateSetting(installed.id, 'greeting', 'Preserve this')
    const filename = path.join(root, 'data', installed.id, 'settings.json')
    await fs.writeFile(filename, '{broken')
    const doc = await registry()
    delete doc.installations[0].contentDigest
    await fs.writeFile(path.join(root, 'registry.json'), JSON.stringify(doc))
    await fs.writeFile(path.join(root, 'package-update.json'), '{broken legacy unscoped journal')
    const reopened = new ExtensionManager(root)
    const listed = (await reopened.list()).extensions[0]
    expect(listed).toMatchObject({ id: installed.id, diagnostics: [expect.objectContaining({ code: 'settings_unreadable' })] })
    expect(listed.diagnostics ?? []).not.toContainEqual(expect.objectContaining({ code: 'recovery_blocked' }))
    expect((await reopened.readAppDocument(installed.id, 'notes')).srcDoc).toContain('1.0.0')
    expect((await reopened.setEnabled(installed.id, false)).enabled).toBe(false)
    expect(await fs.readFile(filename, 'utf8')).toBe('{broken')
  })
})
