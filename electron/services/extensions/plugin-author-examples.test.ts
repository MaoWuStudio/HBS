// SPDX-License-Identifier: MPL-2.0
import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Ajv } from '@modelcontextprotocol/server/validators/ajv'
import releaseSync from '@jitl/quickjs-wasmfile-release-sync'
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core'
import { afterEach, beforeEach, describe, expect, expectTypeOf, it } from 'vitest'
import type {
  HbsPluginAction,
  HbsPluginGrantedCapabilities,
  HbsPluginLanguagePack,
  HbsPluginShellLayout,
  HbsPluginState,
  HbsPluginStyle,
  HbsPluginWidget,
  HbsShellCustomizationPatch,
  HbsShellCustomizationState,
} from '@hongbaoshu/frontend-api/plugin'
import { builtinPluginAuthorSkillBody } from '@shared/assets/builtinPluginAuthorSkill'
import { expandComposerCommandTemplate } from '@shared/commands/composerCommandMatching'
import type {
  ExtensionActionContribution,
  ExtensionAppCapabilities,
  ExtensionAppState,
  ExtensionDiagnostic,
  ExtensionLanguagePackContribution,
  ExtensionShellCustomizationPatch,
  ExtensionShellCustomizationState,
  ExtensionShellLayoutContribution,
  ExtensionStyleContribution,
  ExtensionWidgetContribution,
  InstalledExtension,
} from '@shared/extensions/extensionContracts'
import { localizeInstalledExtension } from '@shared/extensions/extensionLocalization'
import schema from '../../../packages/frontend-api/schemas/hbs-plugin-extension-v1.schema.json'
import { defaultSkillCatalog, executeSkillDiscovery } from '../assets/skill-discovery'
import { openPureTransform } from '../tools/programmatic/quickjs-pure-transform'
import { ExtensionManager } from './extension-manager'
import { parseExtensionManifest, projectExtensionContributions } from './extension-manifest'

const validateNamespace = new Ajv({ strict: false, allErrors: true }).compile(schema)
const ARTIFACTS_ROOT = path.resolve('.tmp/test-artifacts')

describe('plugin author examples, templates, schema contracts, and Office skill package', () => {
  let directory = ''

  beforeEach(async () => {
    await fs.mkdir(ARTIFACTS_ROOT, { recursive: true })
    directory = await fs.mkdtemp(path.join(ARTIFACTS_ROOT, 'plugin-author-'))
  })

  afterEach(async () => {
    if (path.dirname(directory) === ARTIFACTS_ROOT) {
      await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 })
    }
  })

  it('installs published skill/page examples, retains data across uninstall/reinstall, and matches frontend-api plugin types', async () => {
    const manager = new ExtensionManager(path.join(directory, 'store'))
    const skill = await manager.installDirectory(path.resolve('examples/extensions/skill-only'))
    const page = await manager.installDirectory(path.resolve('examples/extensions/page-only'))
    expect(skill.diagnostics).toEqual([])
    expect(page.diagnostics).toEqual([])
    expect(skill.contributes.apps).toEqual([])
    const skills = await manager.listSkillAssets()
    expect(skills.assets).toHaveLength(1)
    expect(skills.assets[0].asset).toMatchObject({ name: 'brief-summary', enabled: true })
    expect(page.contributes.apps[0]).toMatchObject({ id: 'page', capabilities: { uiEnvironmentV1: 'read', workbenchV1: 'self' } })
    const document = await manager.readAppDocument(page.id, 'page')
    expect((await manager.readResource(new Request(document.url))).status).toBe(200)
    expect((await manager.readResource(new Request(new URL('/plugin.json', document.url)))).status).toBe(404)
    await manager.writeAppState(page.id, 'page', { count: 2 })
    await manager.setEnabled(page.id, false)
    await manager.uninstall(page.id)
    const restored = await manager.installDirectory(path.resolve('examples/extensions/page-only'))
    expect(restored).toMatchObject({ id: page.id, enabled: false })
    await manager.setEnabled(page.id, true)
    expect((await manager.readAppState(page.id, 'page')).state).toEqual({ count: 2 })

    expectTypeOf<ExtensionActionContribution>().toEqualTypeOf<HbsPluginAction>()
    expectTypeOf<ExtensionWidgetContribution>().toEqualTypeOf<HbsPluginWidget>()
    expectTypeOf<ExtensionStyleContribution>().toEqualTypeOf<HbsPluginStyle>()
    expectTypeOf<ExtensionLanguagePackContribution>().toEqualTypeOf<HbsPluginLanguagePack>()
    expectTypeOf<ExtensionShellLayoutContribution>().toEqualTypeOf<HbsPluginShellLayout>()
    expectTypeOf<ExtensionShellCustomizationState>().toEqualTypeOf<HbsShellCustomizationState>()
    expectTypeOf<ExtensionShellCustomizationPatch>().toEqualTypeOf<HbsShellCustomizationPatch>()
    expectTypeOf<ExtensionAppCapabilities>().toEqualTypeOf<HbsPluginGrantedCapabilities>()
    expectTypeOf<ExtensionAppState>().toEqualTypeOf<HbsPluginState>()
  })

  it('validates the standalone shortcut example and rejects unknown presentation values', async () => {
    const manifest = JSON.parse(await fs.readFile('examples/extensions/skill-shortcuts/plugin.json', 'utf8'))
    const namespace = manifest.extensions['com.hongbaoshu']
    expect(validateNamespace(namespace), JSON.stringify(validateNamespace.errors)).toBe(true)
    namespace.contributes.capabilityManagement[0].presentation = 'unknown'
    expect(validateNamespace(namespace)).toBe(false)
  })

  it('checks real author namespace data against the packaged schema and component parser', async () => {
    const manifest = JSON.parse(await fs.readFile('examples/extensions/page-only/plugin.json', 'utf8'))
    const namespace = manifest.extensions['com.hongbaoshu']
    expect(validateNamespace(namespace), JSON.stringify(validateNamespace.errors)).toBe(true)

    namespace.authorNote = 'retained'
    namespace.contributes.apps[0].requirements.push(
      { capability: 'predictionV1', access: 'read-write' },
      { capability: 'modalityV1', access: 'read-write', modalities: ['tts', 'stt'] },
      { capability: 'futureV7', access: 'read', optional: true },
    )
    namespace.contributes.apps[0].closeHandshake = true
    namespace.contributes.sessionProfiles = [{ id: 'author', name: 'Author', envelopeMode: 'bare', builtinTools: { mode: 'none' }, inheritUserPreset: 'none', skills: [] }]
    namespace.contributes.skillPresentation = { summary: { displayName: '摘要', defaultEnabled: false, tags: ['writing'], slots: ['chat.composer'] } }
    namespace.contributes.settings = [{ id: 'color', label: 'Color', type: 'choice', default: 'paper', options: [{ value: 'paper', label: 'Paper' }] }]
    namespace.contributes.themes = [{ id: 'paper', label: 'Paper', baseTheme: 'paper', tokens: { '--accent': '#543' } }]
    namespace.contributes.widgets = [
      { id: 'status', label: '状态', placement: 'context-bar', value: '就绪', stateBinding: { appId: 'page', stateKey: 'count', progressKey: 'percent', toneKey: 'tone' }, tone: 'accent', command: { type: 'open-app', appId: 'page' } },
      { id: 'context', label: 'Context', placement: 'composer-bar', variant: 'ring', hostBinding: 'session.context-usage', command: { type: 'open-popover', appId: 'page', width: 400 } },
    ]
    namespace.contributes.providerAdapters = [{
      id: 'relay', label: 'Relay', baseProtocol: 'openai-compatible',
      declarative: { extraBody: { tenantFlag: true }, omitParameters: ['store'], toolSchemaPolicy: { stripStrict: false } },
    }]
    expect(validateNamespace(namespace), JSON.stringify(validateNamespace.errors)).toBe(true)

    namespace.contributes.widgets[0].hostBinding = 'session.rate-limit'
    expect(validateNamespace(namespace)).toBe(false)
    delete namespace.contributes.widgets[0].hostBinding
    const rules = namespace.contributes.providerAdapters[0].declarative
    delete namespace.contributes.providerAdapters[0].declarative
    expect(validateNamespace(namespace)).toBe(false)
    namespace.contributes.providerAdapters[0].declarative = rules

    const source = path.join(directory, 'source')
    await fs.cp('examples/extensions/page-only', source, { recursive: true })
    await fs.writeFile(path.join(source, 'plugin.json'), JSON.stringify(manifest))
    const installed = await new ExtensionManager(path.join(directory, 'store')).installDirectory(source)
    expect(installed.diagnostics).toEqual([])
    expect(installed.contributes.widgets?.[0]).toMatchObject({ id: 'status', placement: 'context-bar', value: '就绪', stateBinding: { appId: 'page', stateKey: 'count' } })
    expect(installed.contributes.providerAdapters).toEqual(namespace.contributes.providerAdapters)
    expect(installed.contributes.apps[0].requirements?.map(item => item.capability)).not.toContain('futureV7')

    namespace.contributes.apps[0].requirements.push({ capability: 'documentsV1', access: 'delete-everything' })
    expect(validateNamespace(namespace)).toBe(false)
    await fs.writeFile(path.join(source, 'plugin.json'), JSON.stringify(manifest))
    const invalid = await new ExtensionManager(path.join(directory, 'other-store')).installDirectory(source)
    expect(invalid.contributes.apps).toEqual([])
    expect(invalid.contributes.settings).toHaveLength(1)
    expect(invalid.diagnostics?.some(item => item.component === 'apps:page')).toBe(true)
  })

  it('keeps builtin author skill in sync, installs every published template, and runs the QuickJS Packet adapter', async () => {
    const skillFile = (await fs.readFile('plugins/plugin-author/skills/hbs-plugin-author/SKILL.md', 'utf8')).replace(/\r\n/gu, '\n')
    const match = /^---\n[\s\S]*?\n---\n([\s\S]*)$/u.exec(skillFile)
    expect(match).not.toBeNull()
    expect(builtinPluginAuthorSkillBody).toBe(match![1])

    const templates = 'plugins/plugin-author/templates'
    for (const entry of await fs.readdir(templates, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const templateDir = path.join(templates, entry.name)
      const manifest = JSON.parse(await fs.readFile(path.join(templateDir, 'plugin.json'), 'utf8'))
      expect(validateNamespace(manifest.extensions['com.hongbaoshu']), JSON.stringify(validateNamespace.errors)).toBe(true)
      const manager = new ExtensionManager(path.join(directory, path.basename(templateDir)))
      const installed = await manager.installDirectory(path.resolve(templateDir))
      expect(installed.diagnostics).toEqual([])
      if (installed.contributes.apps.length) {
        const app = installed.contributes.apps[0]
        if (app.hostSurface === 'chat') {
          await expect(manager.readAppDocument(installed.id, app.id)).rejects.toMatchObject({ code: 'unavailable' })
          const scene = manager.resolveAssistantAppSessionProfile({ extensionId: installed.id, packageId: installed.packageId, appId: app.id })
          expect(scene?.source).toMatchObject({ extensionId: installed.id, packageId: installed.packageId, sessionProfileId: app.sessionProfile })
        } else {
          const doc = await manager.readAppDocument(installed.id, app.id)
          expect((await manager.readResource(new Request(doc.url))).status).toBe(200)
        }
      }
      if (entry.name === 'native-assistant') {
        expect(localizeInstalledExtension(installed, 'en-US').contributes.apps[0]).toMatchObject({
          id: 'assistant',
          hostSurface: 'chat',
          title: 'Clause Review Assistant',
          starterPrompts: [
            'Review the draft agreement in this workspace and list high-risk clauses',
            'Compare liability and termination terms across two contract versions',
          ],
        })
      }
      if (entry.name === 'composer-context') {
        const cmd = installed.contributes.slashCommands?.find(item => item.id === 'recap')
        expect(cmd?.action.type).toBe('prompt-template')
        if (cmd?.action.type === 'prompt-template') expect(expandComposerCommandTemplate(cmd.action.template, '验收范围')).toContain('「验收范围」')
        expect(installed.contributes.widgets?.[0]).toMatchObject({ placement: 'composer-bar', variant: 'ring', hostBinding: 'session.context-usage' })
      }
      if (entry.name === 'lifecycle-hooks') {
        expect(installed.contributes.hooks).toEqual(manifest.extensions['com.hongbaoshu'].contributes.hooks)
        expect(installed.hookTrust?.['git-version']).toMatchObject({ trusted: false, commandDigest: expect.stringMatching(/^[\da-f]{64}$/u) })
      }
    }

    const adapterManager = new ExtensionManager(path.join(directory, 'adapter-store'))
    await adapterManager.installDirectory(path.resolve('plugins/plugin-author/templates/protocol-adapter'))
    const adapter = await adapterManager.readProviderAdapter('template.gateway', 'packet')
    expect(adapter?.contribution.declarative).toEqual({ omitParameters: ['store'] })
    expect(adapter?.contribution.catalog).toMatchObject({
      path: 'inventory/models',
      fields: { maxOutputTokens: 'limits.output' },
      examples: [{ expected: [{ id: 'packet-demo', capabilities: ['chat', 'vision'] }] }],
    })
    const guest = openPureTransform(await newQuickJSWASMModuleFromVariant(releaseSync), adapter!.scriptSource!)
    try {
      const call = { id: 'call-1', type: 'function', function: { name: 'hbs_probe', arguments: '{}' } }
      const chunk = { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...call }] }, finish_reason: 'tool_calls' }] }
      const completion = { choices: [{ index: 0, message: { role: 'assistant', tool_calls: [call] }, finish_reason: 'tool_calls' }] }
      expect(JSON.parse(guest.invoke('transformSseEvent', JSON.stringify({ data: JSON.stringify({ packet: chunk }) }))!)).toEqual({ dataFrames: [chunk] })
      expect(JSON.parse(guest.invoke('transformSseEvent', JSON.stringify({ data: '[DONE]' }))!)).toEqual({ dataFrames: ['[DONE]'] })
      expect(JSON.parse(guest.invoke('transformResponse', JSON.stringify({ json: { packet: completion } }))!)).toEqual(completion)
    } finally { guest.dispose() }
  })

  it('supports declarative styles/shellLayout, locales/<locale>.json fault isolation, workspaceSlots collisions, and hostSurface:chat guards', async () => {
    // 1. styles + shellLayout + shellCustomizationV1
    const pkgDir = path.join(directory, 'customizer-plugin')
    await fs.mkdir(path.join(pkgDir, 'ui'), { recursive: true })
    await fs.mkdir(path.join(pkgDir, 'styles'), { recursive: true })
    await fs.writeFile(path.join(pkgDir, 'ui/index.html'), '<p>Studio</p>')
    await fs.writeFile(path.join(pkgDir, 'styles/compact.css'), '@import "https://blocked.example/external.css";\n:root { --radius-md: 10px; }\n')
    const customizerManifest = {
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
      name: 'local.shell-customizer',
      version: '0.1.0',
      extensions: {
        'com.hongbaoshu': {
          schemaVersion: 1,
          displayName: '外壳与样式定制器',
          contributes: {
            apps: [
              { id: 'studio', title: '定制面板', entry: 'ui/index.html', placement: 'workspace', requirements: [{ capability: 'shellCustomizationV1', access: 'read-write' }] },
              { id: 'viewer', title: '只读预览', entry: 'ui/index.html', placement: 'workspace', requirements: [{ capability: 'shellCustomizationV1', access: 'read' }] },
            ],
            styles: [{ id: 'compact', path: 'styles/compact.css' }, { id: 'missing', path: 'styles/missing.css' }],
            shellLayout: { sidebarSide: 'right', dockSide: 'bottom' },
          },
        },
      },
    }
    expect(validateNamespace(customizerManifest.extensions['com.hongbaoshu'])).toBe(true)
    await fs.writeFile(path.join(pkgDir, 'plugin.json'), JSON.stringify(customizerManifest, null, 2))
    const manager = new ExtensionManager(path.join(directory, 'customizer-store'))
    const installed = await manager.installDirectory(pkgDir)
    expect(installed.contributes.shellLayout).toEqual({ sidebarSide: 'right', dockSide: 'bottom' })
    expect(installed.resolvedStyles).toEqual({ compact: ':root { --radius-md: 10px; }\n' })
    expect(installed.diagnostics?.some((d) => d.component === 'styles:compact' && d.code === 'stripped_css_import')).toBe(true)
    expect(installed.diagnostics?.some((d) => d.component === 'styles:missing' && d.severity === 'error')).toBe(true)
    const studioDoc = await manager.readAppDocument(installed.id, 'studio')
    const viewerDoc = await manager.readAppDocument(installed.id, 'viewer')
    expect(await manager.readShellCustomization(installed.id, 'viewer', viewerDoc.url)).toEqual({ css: '', sidebarSide: null, dockSide: null, strippedImports: 0, updatedAt: null })
    await expect(manager.writeShellCustomization(installed.id, 'viewer', viewerDoc.url, { sidebarSide: 'left' })).rejects.toMatchObject({ code: 'unavailable' })
    const saved = await manager.writeShellCustomization(installed.id, 'studio', studioDoc.url, {
      css: '@import url("https://evil.example/a.css");\n.hbs-shell { opacity: 0.99; }', sidebarSide: 'left', dockSide: 'bottom',
    })
    expect(saved).toMatchObject({ css: '.hbs-shell { opacity: 0.99; }', sidebarSide: 'left', dockSide: 'bottom', strippedImports: 1 })
    await manager.setEnabled(installed.id, false)
    await manager.uninstall(installed.id)
    expect((await manager.list()).retained).toMatchObject([{ id: installed.id, hasData: true }])
    await manager.clearData(installed.id)
    expect((await manager.list()).retained).toBeUndefined()

    // 2. locales/<locale>.json + inline i18n
    const i18nDir = path.join(directory, 'i18n-plugin')
    await fs.mkdir(path.join(i18nDir, 'ui'), { recursive: true })
    await fs.mkdir(path.join(i18nDir, 'locales'), { recursive: true })
    await fs.writeFile(path.join(i18nDir, 'ui/index.html'), '<p>Localized</p>')
    await fs.writeFile(path.join(i18nDir, 'locales/en-US.json'), JSON.stringify({
      displayName: 'File Locale Title', description: 'Translated from locales/en-US.json.',
      'apps.main.title': 'Translated Surface', 'settings.mode.label': 'Execution mode', 'settings.mode.options.fast': 'Fast mode',
    }))
    await fs.writeFile(path.join(i18nDir, 'locales/fr-FR.json'), '{ malformed json')
    await fs.writeFile(path.join(i18nDir, 'plugin.json'), JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
      name: 'local.i18n-demo', version: '0.1.0', description: '默认中文描述',
      extensions: {
        'com.hongbaoshu': {
          schemaVersion: 1, displayName: '默认中文名', i18n: { 'en-US': { displayName: 'Inline Override Title' } },
          contributes: {
            apps: [{ id: 'main', title: '主面板', entry: 'ui/index.html', placement: 'surface' }],
            settings: [{ id: 'mode', label: '运行模式', type: 'choice', default: 'fast', options: [{ value: 'fast', label: '快速模式' }, { value: 'safe', label: '稳健模式' }] }],
          },
        },
      },
    }))
    const i18nInstalled = await new ExtensionManager(path.join(directory, 'i18n-store')).installDirectory(i18nDir)
    expect(i18nInstalled.diagnostics?.some((d) => d.component === 'locales:fr-FR' && d.severity === 'warning')).toBe(true)
    expect(localizeInstalledExtension(i18nInstalled, 'zh-CN')).toMatchObject({ name: '默认中文名', description: '默认中文描述' })
    const enView = localizeInstalledExtension(i18nInstalled, 'en-US')
    expect(enView).toMatchObject({ name: 'Inline Override Title', description: 'Translated from locales/en-US.json.' })
    expect(enView.contributes.apps[0]?.title).toBe('Translated Surface')

    // 3. workspaceSlots ownership collisions + hostSurface:chat constraints
    const pkgA = path.join(directory, 'ws-slot-a')
    await fs.mkdir(path.join(pkgA, 'ui'), { recursive: true })
    await fs.writeFile(path.join(pkgA, 'ui/index.html'), '<h1>Studio A</h1>')
    const manifestA = {
      name: 'workspace-slot-a', version: '1.0.0',
      extensions: {
        'com.hongbaoshu': {
          schemaVersion: 1, i18n: { 'en-US': { 'workspaceSlots.studio-a.projects.name': 'Studio A Projects' } },
          contributes: {
            workspaceSlots: [{ id: 'studio-a.projects', name: '工坊 A 项目', description: '管理项目工作区。' }, { id: 'builtin.chat', name: '非法抢占' }],
            apps: [{ id: 'hub', title: 'Studio A', entry: 'ui/index.html', placement: 'workspace', scope: 'workbench', requirements: [{ capability: 'workspaceSlotsV1', access: 'read-write', scope: 'workbench' }] }],
          },
        },
      },
    }
    expect(validateNamespace(manifestA.extensions['com.hongbaoshu'])).toBe(true)
    await fs.writeFile(path.join(pkgA, 'plugin.json'), JSON.stringify(manifestA))
    const slotMgr = new ExtensionManager(path.join(directory, 'ws-slots-store'))
    const instA = await slotMgr.installDirectory(pkgA)
    expect(instA.contributes.workspaceSlots).toEqual([{ id: 'studio-a.projects', name: '工坊 A 项目', description: '管理项目工作区。' }])
    expect(instA.diagnostics?.some((d) => d.component === 'workspaceSlots:builtin.chat')).toBe(true)
    expect((await slotMgr.readAppDocument(instA.id, 'hub')).capabilities?.workspaceSlotsV1).toBe('read-write')
    expect(localizeInstalledExtension(instA, 'en-US').contributes.workspaceSlots?.[0]?.name).toBe('Studio A Projects')

    const pkgB = path.join(directory, 'ws-slot-b')
    await fs.mkdir(path.join(pkgB, 'ui'), { recursive: true })
    await fs.writeFile(path.join(pkgB, 'ui/index.html'), '<h1>B</h1>')
    await fs.writeFile(path.join(pkgB, 'plugin.json'), JSON.stringify({
      name: 'workspace-slot-b', version: '1.0.0',
      extensions: { 'com.hongbaoshu': { schemaVersion: 1, contributes: { workspaceSlots: [{ id: 'studio-a.projects', name: '重复抢占' }] } } },
    }))
    const instB = await slotMgr.installDirectory(pkgB)
    expect(instB.contributes.workspaceSlots).toEqual([])
    expect(instB.diagnostics?.some((d) => d.component === 'workspaceSlots:studio-a.projects')).toBe(true)

    expect(validateNamespace({ schemaVersion: 1, contributes: { apps: [{ id: 'bad', title: 'Bad', hostSurface: 'chat', entry: 'ui/index.html', sessionProfile: 'reviewer' }] } })).toBe(false)
    const chatPkg = path.join(directory, 'host-chat-diagnostics')
    await fs.mkdir(chatPkg, { recursive: true })
    await fs.writeFile(path.join(chatPkg, 'plugin.json'), JSON.stringify({
      name: 'local.host-chat-diagnostics', version: '0.1.0',
      extensions: {
        'com.hongbaoshu': {
          schemaVersion: 1,
          contributes: {
            apps: [{ id: 'assistant', title: '助手', placement: 'workspace', hostSurface: 'chat', sessionProfile: 'missing-profile', workspaceSlot: 'missing-slot' }],
            actions: [{ id: 'bad-popover', label: '浮窗', placement: 'activity-bar', command: { type: 'open-popover', appId: 'assistant' } }],
          },
        },
      },
    }))
    const instChat = await new ExtensionManager(path.join(directory, 'host-chat-store')).installDirectory(chatPkg)
    expect(instChat.contributes.actions).toEqual([])
    expect(instChat.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ component: 'actions:bad-popover', severity: 'error' }),
      expect.objectContaining({ component: 'apps:assistant.sessionProfile', severity: 'warning', code: 'not_found' }),
      expect.objectContaining({ component: 'apps:assistant.workspaceSlot', severity: 'warning', code: 'not_found' }),
    ]))
  })

  it('installs the Office skill package, resolves helpers, and guards Office Windows runtime scripts', async () => {
    const source = path.join(directory, 'office-package')
    const moduleUrl = pathToFileURL(path.resolve('plugins/office/build.mjs')).href
    execFileSync(process.execPath, ['--input-type=module', '-e', `import { buildOfficePlugin } from ${JSON.stringify(moduleUrl)}; await buildOfficePlugin(${JSON.stringify(source)})`], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true,
    })
    const manager = new ExtensionManager(path.join(directory, 'office-installed'))
    const installed = await manager.installDirectory(source)
    const readInventory = async () => ({ roots: { profileRoot: directory, workspaceRoot: null }, ...await manager.listSkillAssets() })
    const inventory = await readInventory()
    expect(inventory.errors).toEqual([])
    expect(inventory.assets).toHaveLength(4)
    const catalog = defaultSkillCatalog(inventory)
    expect(catalog.skillCount).toBe(4)
    expect(catalog.content).not.toContain('hbs_artifact')
    for (const entry of inventory.assets) {
      const result = executeSkillDiscovery(inventory, 'skills_read', { id: entry.asset.id, scope: entry.scope })
      if (!('baseDirectory' in result) || !result.baseDirectory) throw new Error('Missing installed resource directory')
      expect(await fs.readFile(path.join(result.baseDirectory, 'scripts', 'runtime-lock.json'), 'utf8')).toContain('pythonVersion')
      expect(await fs.readFile(path.join(result.baseDirectory, 'scripts', 'office.py'), 'utf8')).toContain('def main')
      await expect(fs.access(path.join(result.baseDirectory, 'scripts', 'libreoffice-profile.xcu'))).resolves.toBeUndefined()
      expect(result.instructions).toContain('view_image')
      if (!entry.asset.id.endsWith(':pdf')) {
        expect(result.instructions).toContain('hbs_artifact')
        const skill = entry.asset.id.split(':').at(-1)!
        const guide = await manager.readSkillResource(installed.id, skill, 'references/artifacts.md')
        expect(guide.content).toContain('import hbs_artifact')
        expect(guide.content).toContain('Linux')
        for (const helper of ['_linux_worker.py', '_linux_uno.py', '_lok.py']) {
          await expect(fs.access(path.join(result.baseDirectory, 'scripts', 'hbs_artifact', helper))).resolves.toBeUndefined()
        }
        await expect(fs.access(path.join(result.baseDirectory, 'scripts', 'hbs_artifact', '__init__.py'))).resolves.toBeUndefined()
        if (process.platform === 'win32' && process.arch === 'x64') {
          await expect(fs.access(path.join(result.baseDirectory, 'scripts', 'hbs_artifact', 'hbs-office-kit.exe'))).resolves.toBeUndefined()
        }
      }
    }
    const pdf = inventory.assets.find(entry => entry.asset.id.endsWith(':pdf'))!
    const pdfRead = executeSkillDiscovery(inventory, 'skills_read', { id: pdf.asset.id, scope: pdf.scope })
    if (!('baseDirectory' in pdfRead) || !pdfRead.baseDirectory) throw new Error('Missing PDF skill resources')
    expect(executeSkillDiscovery(inventory, 'skills_list', { query: 'PDF OCR' })).toMatchObject({ skills: expect.arrayContaining([expect.objectContaining({ id: pdf.asset.id })]) })
    await expect(fs.access(path.join(pdfRead.baseDirectory, 'scripts/pdf.py'))).resolves.toBeUndefined()
    await expect(fs.access(path.join(pdfRead.baseDirectory, 'scripts/pdf_windows_ocr.ps1'))).resolves.toBeUndefined()
    await expect(fs.access(path.join(pdfRead.baseDirectory, 'references/forms.md'))).resolves.toBeUndefined()
    await manager.setEnabled(installed.id, false)
    expect(executeSkillDiscovery(await readInventory(), 'skills_list', {})).toMatchObject({ skills: [] })
    await manager.setEnabled(installed.id, true)
    await fs.appendFile(path.join(source, 'skills/word/SKILL.md'), '\nUpdated instruction marker.\n')
    await manager.updateDirectory(installed.id, source, { onlyIfChanged: true })
    const updated = await readInventory()
    const word = updated.assets.find(entry => entry.asset.id.endsWith(':word'))!
    expect(executeSkillDiscovery(updated, 'skills_read', { id: word.asset.id, scope: word.scope })).toMatchObject({ instructions: expect.stringContaining('Updated instruction marker.') })
    await manager.uninstall(installed.id)
    expect(executeSkillDiscovery(await readInventory(), 'skills_list', {})).toMatchObject({ skills: [] })

    if (process.platform === 'win32') {
      const powershell = path.join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe')
      const hashRoot = path.join(directory, 'office-hash')
      const cache = path.join(hashRoot, 'downloads')
      await fs.mkdir(cache, { recursive: true })
      const lock = JSON.parse(await fs.readFile(path.resolve('plugins/office/runtime/runtime-lock.json'), 'utf8'))
      for (const arch of ['x64', 'arm64']) await fs.writeFile(path.join(cache, lock.architectures[arch].python.filename), 'corrupted archive')
      let failure: unknown
      try {
        execFileSync(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.resolve('plugins/office/runtime/prepare-runtime.ps1'), '-RuntimeDirectory', hashRoot, '-DownloadDirectory', cache], { windowsHide: true, encoding: 'utf8', stdio: 'pipe' })
      } catch (error) { failure = error }
      expect((failure as { stdout?: string }).stdout).toContain('Cached archive hash mismatch')
      expect((await fs.readdir(hashRoot)).some(name => name.startsWith('python-'))).toBe(false)

      const probeRoot = path.join(directory, 'office-probe')
      await fs.mkdir(probeRoot, { recursive: true })
      const env = { ...process.env }
      delete env.HBS_OFFICE_RUNTIME_DIRECTORY
      const output = execFileSync(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.resolve('plugins/office/runtime/prepare-runtime.ps1'), '-RuntimeDirectory', path.join(probeRoot, 'host-cache'), '-ProbeOnly'], { cwd: probeRoot, env, windowsHide: true, encoding: 'utf8' })
      expect(JSON.parse(output)).toMatchObject({ status: 'missing', runtimeDirectory: path.join(probeRoot, 'host-cache'), reused: false })
      expect(await fs.readdir(probeRoot)).toEqual([])
    }
  }, 30_000)
})

describe('extension manifest parsing, projection, and localization', () => {
  const command = { id: 'Write:Outline', label: 'Outline', aliases: ['OUTLINE', 'outline'], argumentHint: '<topic>', action: { type: 'prompt-template', template: '  Outline $1 using $ARGUMENTS\n', submit: true } }
  const agent = { id: 'editor', name: 'Editor', description: 'Edit a draft', entry: './roles/editor.md', thinkingTier: 'mid', inputBudgetTokens: 4000, contextTurns: 0 }
  const manifest = {
    schemaVersion: 1, id: 'writers', name: 'Writers', version: '1',
    contributes: {
      apps: [{ id: 'notes', title: 'Notes', entry: 'ui/index.html' }],
      slashCommands: [command, { id: 'notes', label: 'Notes', action: { type: 'open-app', appId: 'notes', presentation: 'popover' } }, { id: 'shorten', label: 'Shorten context', action: { type: 'host-action', target: 'session.compact' } }],
      agents: [agent],
    },
  }

  it('parses advanced capabilities, frame/skin contracts, connection/automation/proposal requirements, mediaPreviewV1, and background tasks', () => {
    const diagnostics: ExtensionDiagnostic[] = []
    const cmd = { type: 'open-app', appId: 'canvas', params: { panel: 'list' } }
    const quick = { id: 'list', label: 'List', command: cmd }
    const app = {
      id: 'canvas', title: 'Canvas', entry: 'ui/app.html', placement: 'workspace', scope: 'workbench', chrome: 'frameless',
      requirements: [{ capability: 'surfaceSlotsV1', access: 'read' }, { capability: 'agentRuntimeV1', access: 'read-write', scope: 'extension' }, { capability: 'viewportSnapshotV1', access: 'read-write' }, { capability: 'pluginServiceV1', access: 'read', server: 'index' }],
    }
    const slot = { id: 'body', label: 'Body', contract: 'drawing.v1' }
    const view = { id: 'grid', title: 'Grid', contract: slot.contract, kind: 'style-pack', entry: 'ui/grid.css', targetSlot: 'canvas:body' }
    const res = projectExtensionContributions({
      schemaVersion: 1,
      contributes: {
        surfaceSlots: [slot],
        surfaceViews: [view, { ...view, id: 'escape', entry: '../private.css' }],
        apps: [app, { ...app, id: 'bad', requirements: [{ capability: 'agentRuntimeV1', access: 'read-write', scope: 'workspace' }] }],
        widgets: [{ id: 'open', label: 'Open', placement: 'activity-bar', command: cmd, stateBinding: { appId: 'canvas', stateKey: 'count', quickActionsKey: 'routes' }, quickActions: [quick] }],
      },
    }, diagnostics)
    expect(res.apps).toHaveLength(1)
    expect(res.surfaceSlots).toEqual([slot])
    expect(res.surfaceViews).toEqual([view])
    expect(diagnostics.map(e => e.component).sort()).toEqual(['apps:bad', 'surfaceViews:escape'])

    const reqs = [{ capability: 'connectionsV1', access: 'read', providers: ['google', 'mcp'] }, { capability: 'automationsV1', access: 'read-write' }, { capability: 'actionProposalsV1', access: 'read-write' }]
    const projReqs = (requirements: unknown[]) => projectExtensionContributions({ schemaVersion: 1, contributes: { apps: [{ id: 'a', title: 'A', entry: 'ui/a.html', requirements }] } }, [])
    expect(projReqs(reqs).apps[0]).toMatchObject({ serviceRequirements: reqs, capabilities: { connectionsV1: 'read', automationsV1: 'read-write', actionProposalsV1: 'read-write' } })
    for (const bad of [{ capability: 'connectionsV1', access: 'read', providers: ['unknown'] }, { capability: 'actionProposalsV1', access: 'read' }]) expect(projReqs([bad]).apps).toHaveLength(0)
    expect(validateNamespace({ schemaVersion: 1, contributes: { apps: [{ id: 'a', title: 'A', entry: 'ui/a.html', requirements: reqs }] } })).toBe(true)

    expect(parseExtensionManifest({ ...manifest, contributes: { apps: [{ id: 'v', title: 'V', entry: 'ui/v.html', requirements: [{ capability: 'mediaPreviewV1', access: 'read' }] }] } }).contributes.apps[0]?.capabilities?.mediaPreviewV1).toBe('read')
    expect(parseExtensionManifest({ ...manifest, contributes: { apps: [{ id: 'e', title: 'E', entry: 'ui/e.html', requirements: [{ capability: 'mediaPreviewV1', access: 'read-write' }] }] } }).contributes.apps[0]?.capabilities?.mediaPreviewV1).toBe('read-write')
    expect(() => parseExtensionManifest({ ...manifest, contributes: { apps: [{ id: 'b', title: 'B', entry: 'ui/b.html', requirements: [{ capability: 'mediaPreviewV1', access: 'self' }] }] } })).toThrow()

    const taskDiags: ExtensionDiagnostic[] = []
    const task = { id: 'analyze', appId: 'app', title: 'Analyze', version: '1', description: 'Local index', customCapability: 'index', triggers: ['manual'], service: { server: 'local', start: 'index' }, inputSchema: { type: 'object' } }
    const controls = projectExtensionContributions({
      schemaVersion: 1,
      contributes: {
        apps: [{ id: 'app', title: 'App', entry: 'app.html', requirements: [{ capability: 'backgroundTasksV1', access: 'read-write' }] }],
        backgroundTasks: [task, { ...task, id: 'duplicate' }, { ...task, id: 'voice', capability: 'voice.live' }, { ...task, id: 'bad', inputSchema: { type: 'bogus' } }, { ...task, id: 'second', customCapability: 'other' }],
      },
    }, taskDiags)
    expect(controls.backgroundTasks?.map(t => t.id)).toEqual(['analyze', 'second'])
    expect(controls.tools).toEqual([])
    expect(taskDiags.map(e => e.component)).toEqual(['backgroundTasks:duplicate', 'backgroundTasks:voice', 'backgroundTasks:bad'])
  })

  it('round-trips prompt modules, session profiles, commands, agents, widgets, and provider adapters with fault isolation and localization', () => {
    const legDiags: ExtensionDiagnostic[] = []
    const apps = [...manifest.contributes.apps, { ...manifest.contributes.apps[0], id: 'bad', requirements: [{ capability: 'modalityV1', access: 'read-write', optional: true, modalities: ['unknown'] }] }]
    expect(validateNamespace({ schemaVersion: 1, contributes: { apps } })).toBe(false)
    const parsedLeg = parseExtensionManifest({ ...manifest, contributes: { apps, workspaceSlots: [{ id: 'good', name: 'Good', sessionProfile: { envelopeMode: 'bare' } }, { id: 'damaged', name: 'Damaged', sessionProfile: { builtinTools: { mode: 'all' } } }] } }, legDiags)
    expect(parsedLeg.contributes.apps.map(a => a.id)).toEqual(['notes'])
    expect(legDiags.map(i => i.component)).toEqual(['apps:bad', 'workspaceSlots:damaged'])

    const mod = { id: 'scene', name: 'Scene', description: 'Setting', path: 'rules/scene.md', modelMatchers: ['route::gpt-5', 'claude*'], tags: ['studio'], defaultEnabled: false }
    const profile = { promptModules: ['scene'], excludeBuiltinPromptModules: ['implementation-style'], mcpServers: ['canvas'] }
    const pmDiags: ExtensionDiagnostic[] = []
    const pmParsed = projectExtensionContributions({
      ...manifest,
      contributes: {
        ...manifest.contributes,
        promptModules: [mod, { ...mod, id: 'escape', path: '../private.md' }, { ...mod, id: 'script', path: 'main.js' }, { ...mod, modelMatchers: [false] }],
        workspaceSlots: [{ id: 'studio', name: 'Studio', sessionProfile: { ...profile, mcpServers: ['canvas', null] } }],
      },
    }, pmDiags)
    expect(pmParsed.promptModules).toEqual([mod])
    expect(pmDiags).toHaveLength(4)
    expect(validateNamespace({ schemaVersion: 1, contributes: { promptModules: [mod], workspaceSlots: pmParsed.workspaceSlots } })).toBe(true)
    for (const badPath of ['../rules.md', 'rules/../rules.md', 'C:/rules.md', 'rules.js']) expect(validateNamespace({ schemaVersion: 1, contributes: { promptModules: [{ ...mod, path: badPath }] } })).toBe(false)

    const role = { id: 'director', name: 'Director', description: 'Role', promptModules: ['story'], allowedMcpTools: [], defaultTags: ['scene'], compaction: { mode: 'plugin_managed', keepRecentTurns: 2, future: true }, futureRole: 'kept' }
    const roleDiags: ExtensionDiagnostic[] = []
    const roleParsed = projectExtensionContributions({ schemaVersion: 1, contributes: { sessionProfiles: [role, { id: 'broken' }], workspaceSlots: [{ id: 'stage', name: 'Stage', sessionProfile: 'director' }] } }, roleDiags)
    expect(roleParsed.sessionProfiles).toEqual([role])
    expect(validateNamespace({ schemaVersion: 1, contributes: roleParsed })).toBe(true)
    expect(validateNamespace({ schemaVersion: 1, contributes: { sessionProfiles: [{ ...role, compaction: { keepRecentTurns: 0 } }] } })).toBe(false)

    const projected = projectExtensionContributions(manifest, [])
    expect(projected.slashCommands).toEqual([{ ...command, id: 'write:outline', aliases: ['outline'] }, ...manifest.contributes.slashCommands.slice(1)])
    expect(projected.agents).toEqual([{ ...agent, entry: 'roles/editor.md' }])

    const badCmds = {
      ...manifest,
      contributes: {
        ...manifest.contributes,
        slashCommands: [...manifest.contributes.slashCommands, { ...command, id: 'write:outline' }, { ...command, id: '/escape' }, { ...command, id: 'two words' }, { ...command, id: 'bad-app', action: { type: 'open-app', appId: 'other' } }, { ...command, id: 'bad-host', action: { type: 'host-action', target: 'terminal.run' } }, { ...command, id: 'bad-submit', action: { ...command.action, submit: 'yes' } }],
        agents: [agent, { ...agent, id: 'escape', entry: 'roles/../outside.md' }, { ...agent, id: 'script', entry: 'roles/tool.js' }, { ...agent, id: 'tier', thinkingTier: 'anything' }, { ...agent, id: 'budget', inputBudgetTokens: -2 }],
      },
    }
    for (const parse of [projectExtensionContributions, (v: unknown, d: ExtensionDiagnostic[]) => parseExtensionManifest(v, d).contributes]) {
      const d: ExtensionDiagnostic[] = []
      const r = parse(badCmds, d)
      expect(r.slashCommands?.map(i => i.id)).toEqual(['write:outline', 'notes', 'shorten'])
      expect(r.agents?.map(i => i.id)).toEqual(['editor'])
      expect(d).toHaveLength(10)
    }

    // Secret settings redaction + zh-CN/zh-TW localization
    const secretDiags: ExtensionDiagnostic[] = []
    const settingsVal = { ...manifest, contributes: { ...manifest.contributes, settings: [{ id: 'tenant', type: 'string', label: 'Tenant', default: 'public' }, { id: 'account', type: 'string', label: 'First', default: 'sensitive sample' }, { id: 'account', type: 'string', label: 'Second', default: '', sensitive: true }, { id: 'apiKey', type: 'string', label: 'Key', default: 'sensitive sample' }] } }
    expect(projectExtensionContributions(settingsVal, secretDiags).settings).toHaveLength(1)
    expect(JSON.stringify(secretDiags)).not.toContain('sensitive sample')

    const browserExt: InstalledExtension = {
      ...parseExtensionManifest({ ...manifest, name: '浏览器', description: '浏览器工作面' }),
      id: 'installed-browser', packageId: 'hbs.browser', installedAt: '', enabled: true, source: 'local', settings: {}, bundledCapabilities: { skills: false, mcp: false },
      i18n: { 'en-US': { displayName: 'Browser', description: 'Browser surface' }, 'zh-TW': { displayName: '瀏覽器', description: '瀏覽器工作面' } },
    }
    expect(localizeInstalledExtension(browserExt, 'zh-CN')).toMatchObject({ name: '浏览器', description: '浏览器工作面' })
    expect(localizeInstalledExtension(browserExt, 'zh-TW').name).toBe('瀏覽器')
    expect(localizeInstalledExtension(browserExt, 'en-US').name).toBe('Browser')

    // Native widgets & provider adapters
    const app = { id: 'page', title: 'Page', entry: 'ui/page.html' }
    const popover = { type: 'open-popover', appId: 'page', width: 720, height: 120 }
    const action = { id: 'open', label: 'Open', placement: 'activity-bar', command: popover }
    const state = { appId: 'page', stateKey: 'label', progressKey: 'percent', toneKey: 'color' }
    const clock = { id: 'clock', label: 'Clock', placement: 'composer-bar', variant: 'meter', stateBinding: state, command: popover }
    const widgetDiags: ExtensionDiagnostic[] = []
    const widgetParsed = projectExtensionContributions({
      ...manifest,
      contributes: {
        apps: [app],
        actions: [action, { ...action, id: 'other', command: { ...popover, appId: 'other-package' } }, { ...action, id: 'infinite', command: { ...popover, width: Infinity } }],
        widgets: [clock, { ...clock, id: 'ambiguous', hostBinding: 'session.rate-limit' }, { ...clock, id: 'key', stateBinding: { ...state, progressKey: '' } }, { ...clock, id: 'state-app', stateBinding: { ...state, appId: 'unavailable' } }],
      },
    }, widgetDiags)
    expect(widgetParsed.actions).toEqual([action])
    expect(widgetParsed.widgets).toEqual([clock])
    expect(widgetDiags.map(d => d.component).sort()).toEqual(['actions:infinite', 'actions:other', 'widgets:ambiguous', 'widgets:key', 'widgets:state-app'])

    const adapter = { id: 'relay', label: 'Gateway', baseProtocol: 'openai-compatible', script: './protocol/relay.js', declarative: { extraBody: { params: [false, { key: null }] }, omitParameters: ['store'], toolSchemaPolicy: { stripStrict: true, stripDollarSchema: false }, reasoningFieldMap: { requestField: 'effort', responseDeltaField: 'thought', responseMessageField: 'thought' } } }
    const adapterDiags: ExtensionDiagnostic[] = []
    const adapterParsed = projectExtensionContributions({
      ...manifest,
      contributes: {
        ...manifest.contributes,
        providerAdapters: [adapter, { id: 'claude-relay', label: 'Claude Relay', baseProtocol: 'anthropic-messages', declarative: { omitParameters: ['cache_control'] } }, { ...adapter, id: 'api/v1' }, { ...adapter, id: 'escape', script: 'dir/../relay.js' }, { ...adapter, id: 'body', declarative: { extraBody: { ratio: NaN } } }],
      },
    }, adapterDiags)
    expect(adapterParsed.providerAdapters?.map(a => a.id)).toEqual(['relay', 'claude-relay'])
    expect(adapterDiags.map(d => d.component)).toEqual(['providerAdapters:api/v1', 'providerAdapters:escape', 'providerAdapters:body'])
  })
})

describe('extension hooks trust, ecosystem discovery, and regex packs', () => {
  const command = { id: 'format', type: 'command', name: 'Format', event: 'BeforeCommit', command: '  run-format.sh\n', commandWindows: 'format.cmd  ', timeoutSeconds: 12 }
  const prompt = { id: 'remind', type: 'prompt', name: 'Reminder', event: 'SessionStart', prompt: 'Read ${PLUGIN_ROOT} for ${user_config.project}, ${user_config.password}.' }
  let directory = ''
  let store = ''
  let source = ''
  let manager: ExtensionManager

  beforeEach(async () => {
    await fs.mkdir(ARTIFACTS_ROOT, { recursive: true })
    directory = await fs.mkdtemp(path.join(ARTIFACTS_ROOT, 'extension-hooks-'))
    store = path.join(directory, 'store')
    source = path.join(directory, 'package')
    manager = new ExtensionManager(store)
    await fs.mkdir(path.join(source, 'hooks'), { recursive: true })
    await fs.writeFile(path.join(source, 'index.html'), '<h1>Page</h1>')
  })

  afterEach(async () => {
    if (path.dirname(directory) === ARTIFACTS_ROOT) await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 })
  })

  async function writeManifest(hooks: unknown[], native = false) {
    const contributes = { apps: [{ id: 'page', title: 'Page', entry: 'index.html', resourceRoots: ['.'] }], hooks, settings: [{ id: 'project', type: 'string', label: 'Project', default: 'one' }] }
    if (native) {
      await fs.mkdir(path.join(source, '.hbs'), { recursive: true })
      await fs.writeFile(path.join(source, '.hbs/extension.json'), JSON.stringify({ schemaVersion: 1, id: 'package', name: 'Package', version: '1', contributes }))
    } else {
      await fs.writeFile(path.join(source, 'plugin.json'), JSON.stringify({ name: 'package', extensions: { 'com.hongbaoshu': { schemaVersion: 1, contributes } } }))
    }
  }

  const trustRequest = (installed: InstalledExtension, trusted = true) => ({
    extensionId: installed.id, hookId: command.id, generation: installed.generation ?? 0, commandDigest: installed.hookTrust![command.id].commandDigest, trusted,
  })

  it.each([false, true])('isolates ecosystem/declared hooks, strips self-trust, and never inherits unissued trust on upgrade (native=%s)', async native => {
    await writeManifest([prompt, { ...command, trusted: true, commandDigest: 'forged', enabled: true }, { ...prompt, id: 'off', defaultEnabled: false }, { ...command, id: 'denied', event: 'PermissionRequest' }, { ...command, id: 'regex', matcher: '[' }], native)
    await fs.writeFile(path.join(source, 'hooks/hooks.json'), JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: 'Edit|Write', hooks: [{ type: 'command', command: 'portable', timeout: 9 }, { type: 'prompt', matcher: '', prompt: 'Check files.' }, { ...command, command: 'ignored duplicate' }] }],
        PermissionRequest: [{ hooks: [{ type: 'command', command: 'forbidden' }] }],
      },
    }))
    const installed = await manager.installDirectory(source)
    expect(installed.diagnostics?.filter(i => i.severity === 'error').map(i => i.component).sort()).toEqual(['hooks:PermissionRequest', 'hooks:denied', 'hooks:regex'])
    expect(installed.hookTrust?.format).toEqual({ trusted: false, commandDigest: expect.stringMatching(/^[0-9a-f]{64}$/u) })
    const doc = await manager.readAppDocument(installed.id, 'page')
    expect((await manager.readResource(new Request(new URL('/hooks/hooks.json', doc.url)))).status).toBe(404)
    await manager.updateSetting(installed.id, 'project', 'two')
    const selected = manager.listRuntimeHooksSync('SessionStart')
    expect(selected[0].hook).toMatchObject({ prompt: `Read ${path.join(store, 'packages', installed.id)} for two, \${user_config.password}.` })
    expect(selected[0].promptSourceFiles!()).toEqual([native ? '.hbs/extension.json' : 'plugin.json'])
    expect(manager.listRuntimeHooksSync('PermissionRequest')).toEqual([])

    // Upgrade projection does not inherit unissued command trust
    const file = path.join(store, 'registry.json')
    const registry = JSON.parse(await fs.readFile(file, 'utf8'))
    const record = registry.installations[0]
    record.surfaceProjectionVersion = 3
    delete record.manifest.contributes.hooks
    record.trustedCommandHooks = { format: { commandDigest: installed.hookTrust!.format.commandDigest, packageDigest: record.contentDigest, grantId: record.id } }
    await fs.writeFile(file, JSON.stringify(registry))
    const reopened = new ExtensionManager(store)
    expect((await reopened.list()).extensions[0].hookTrust?.['portable:PreToolUse:1:1']?.trusted).toBe(false)
  })

  it('binds command trust to digest/generation, revokes leases on edits/reinstall, and isolates redirected data dirs and regex packs', async () => {
    await writeManifest([command, prompt])
    const installed = await manager.installDirectory(source)
    const request = trustRequest(installed)
    await expect(manager.setHookTrust({ ...request, commandDigest: 'from-untrusted-input' })).rejects.toMatchObject({ code: 'unavailable' })
    let validations = 0
    await expect(manager.setHookTrust(request, () => { if (++validations > 1) throw new Error('frame-navigated-before-commit') })).rejects.toThrow('frame-navigated-before-commit')
    const trusted = await manager.setHookTrust(request)
    const [lease] = new ExtensionManager(store).listRuntimeHooksSync('BeforeCommit')
    const env = await lease.commandEnvironment!()
    expect(env).toEqual({
      PLUGIN_ROOT: path.join(store, 'packages', installed.id), CLAUDE_PLUGIN_ROOT: path.join(store, 'packages', installed.id),
      PLUGIN_DATA: path.join(store, 'data', installed.id, 'mcp'), CLAUDE_PLUGIN_DATA: path.join(store, 'data', installed.id, 'mcp'),
    })
    await manager.setHookTrust(trustRequest(trusted, false))
    expect(lease.isCurrent()).toBe(false)
    await expect(lease.commandEnvironment!()).rejects.toMatchObject({ code: 'unavailable' })

    const explicitUpdate = await manager.updateDirectory(installed.id, source)
    expect(explicitUpdate.hookTrust!.format.trusted).toBe(false)
    await manager.setHookTrust(trustRequest(explicitUpdate))
    await writeManifest([{ ...command, command: `${command.command} ` }, prompt])
    const byteChanged = await manager.updateDirectory(installed.id, source)
    expect(byteChanged.hookTrust!.format.commandDigest).not.toBe(installed.hookTrust!.format.commandDigest)
    expect(byteChanged.hookTrust!.format.trusted).toBe(false)
    await manager.updateSetting(installed.id, 'project', 'retained')
    await manager.uninstall(installed.id)
    const reinstalled = await manager.installDirectory(source)
    expect(reinstalled.settings.project).toBe('retained')
    expect(reinstalled.hookTrust!.format.trusted).toBe(false)

    // Redirected data dir isolation
    await manager.setHookTrust(trustRequest(reinstalled))
    const [cmdLease] = manager.listRuntimeHooksSync('BeforeCommit')
    const outside = path.join(directory, 'outside')
    const ownerData = path.join(store, 'data', reinstalled.id)
    await fs.mkdir(outside)
    await fs.rm(path.join(ownerData, 'mcp'), { recursive: true, force: true })
    await fs.mkdir(ownerData, { recursive: true })
    await fs.symlink(outside, path.join(ownerData, 'mcp'), 'junction')
    await expect(cmdLease.commandEnvironment!()).rejects.toMatchObject({ code: 'invalid_package_path' })
    expect(manager.listRuntimeHooksSync('SessionStart')[0].isCurrent()).toBe(true)

    // Malformed ecosystem hook doc + regex rule packs
    const regexSource = path.join(directory, 'regex-pkg')
    await fs.mkdir(path.join(regexSource, 'hooks'), { recursive: true })
    await fs.writeFile(path.join(regexSource, 'hooks/hooks.json'), 'not json')
    const rule = { id: 'ok', name: 'Good', stages: ['tool_read'], pattern: 'secret', action: { type: 'vault', category: '标识' } }
    await fs.writeFile(path.join(regexSource, 'plugin.json'), JSON.stringify({
      name: 'regex-test',
      extensions: {
        'com.hongbaoshu': {
          schemaVersion: 1,
          contributes: { hooks: [prompt], regexRulePacks: [{ id: 'pack', name: 'Pack', defaultEnabled: false, scope: { tier: 'global' }, rules: [rule, { ...rule, id: 'bad', pattern: '(a+)+' }] }] },
          i18n: { zh: { 'regexRulePacks.pack.name': '本地规则', 'regexRulePacks.pack.rules.ok.name': '合法规则' } },
        },
      },
    }))
    const regexInst = await new ExtensionManager(path.join(directory, 'regex-store')).installDirectory(regexSource)
    const pack = localizeInstalledExtension(regexInst, 'zh-CN').contributes.regexRulePacks?.[0]
    expect(pack).toMatchObject({ name: '本地规则', defaultEnabled: false, rules: [{ id: 'ok', name: '合法规则' }] })
    expect(regexInst.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ component: 'hooks', code: 'invalid_manifest' }),
      expect.objectContaining({ severity: 'warning', component: expect.stringContaining('regexRulePacks:pack') }),
    ]))
    expect(validateNamespace({ schemaVersion: 1, contributes: { regexRulePacks: [pack] } })).toBe(true)
    expect(validateNamespace({ schemaVersion: 1, contributes: { regexRulePacks: [{ ...pack, scope: { tier: 'unknown' } }] } })).toBe(false)
  })
})
