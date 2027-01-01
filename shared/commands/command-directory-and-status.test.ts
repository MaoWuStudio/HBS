// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'

import { parseChatSkillCommand } from '../assets/chatSkillCommand'
import type { InstalledExtension } from '../extensions/extensionContracts'
import { createTranslator, type TranslationKey } from '../i18n/core'
import { classifyCommandForDisplay } from './classifyCommandForDisplay'
import { commandDirectory, commandInfo, type CommandDefinition, type CommandTarget } from './commandDirectory'
import {
  buildCommandExecutionTypedRunnerResultProjection,
  buildHostFullAccessDisplayLabels,
  buildNativeWindowsSandboxDisplayLabels,
  buildNativeWindowsUnelevatedSandboxDisplayLabels,
  parseCommandExecutionSandboxDisplayLabels,
  type CommandExecutionSandboxDisplayLabels,
} from './commandExecutionStatusProjection'
import { layoutScopes, parseCommandLayout, projectLayout } from './commandLayout'
import { withCommandContributions } from './composerCommandCatalog'
import {
  expandComposerCommandTemplate,
  leadingComposerCommand,
  localizeComposerCommands,
  matchComposerCommands,
  parseComposerCommand,
  readComposerCommandQuery,
} from './composerCommandMatching'
import {
  expandPersonalCommand,
  exportPersonalCommand,
  importPersonalCommand,
  parsePersonalCommand,
  personalCommandId,
  sharedPersonalTemplate,
  type PersonalCommandAsset,
} from './personalCommands'

describe('command sandbox receipt projection', () => {
  function legacyHostPolicyReceipt(
    sharedProfile: 'read-only' | 'workspace-write',
  ): CommandExecutionSandboxDisplayLabels {
    return {
      profile: 'hbs-host-policy',
      sharedProfile,
      backendKind: 'hbs_host_policy',
      status: 'ready',
      source: 'host_policy',
      canFallbackToUnsandboxed: false,
      osSandbox: false,
      networkBlocked: false,
      networkIsolation: 'unavailable',
      filesystemIsolation: sharedProfile === 'read-only'
        ? 'hbs_host_policy_read_only'
        : 'hbs_host_policy_workspace_write',
      childProcessContainment: 'contained',
    }
  }

  it('projects a Host-generated receipt into the typed command result', () => {
    const sandbox = legacyHostPolicyReceipt('workspace-write')
    const projection = buildCommandExecutionTypedRunnerResultProjection({
      capabilityName: 'run_command',
      result: {
        ok: true,
        status: 'completed',
        exitCode: 0,
        targetProcessSpawnState: 'started',
        targetProcessFinalStateKnown: true,
        sandbox,
      },
    })

    expect(projection?.sandboxDisplayLabels).toEqual(sandbox)
  })

  it('builds and projects the current full-access execution facts without serializing authority', () => {
    const sandbox = buildHostFullAccessDisplayLabels({ nativeJobContained: true })

    expect(sandbox).toMatchObject({
      profile: 'host-full-access',
      sharedProfile: 'full-access',
      backendKind: 'explicit_host_full_access',
      status: 'ready',
      osSandbox: false,
      networkIsolation: 'not_enforced',
      filesystemIsolation: 'none_full_host_access',
      childProcessContainment: 'contained',
      childProcessesContained: true,
    })
    expect(sandbox).not.toHaveProperty('source')
    expect(buildCommandExecutionTypedRunnerResultProjection({
      capabilityName: 'run_command',
      result: {
        ok: true,
        status: 'completed',
        exitCode: 0,
        targetProcessSpawnState: 'started',
        targetProcessFinalStateKnown: true,
        sandbox,
      },
    })?.sandboxDisplayLabels).toEqual(sandbox)
  })

  it.each([
    ['read-only', 'restricted', true, 'windows_firewall_offline_account'],
    ['workspace-write', 'enabled', false, 'online_account'],
  ] as const)(
    'strictly parses current %s native projection with %s networking',
    (sharedProfile, networkAccess, networkBlocked, networkIsolation) => {
      const sandbox = buildNativeWindowsSandboxDisplayLabels({
        sharedProfile,
        networkAccess,
        privateDesktopUsed: true,
        childProcessContainment: 'unknown',
        nativeSandboxVerified: true,
      })

      expect(sandbox).toMatchObject({
        profile: 'windows-os-sandbox',
        backendKind: 'codex_native_windows_elevated',
        osSandbox: true,
        networkBlocked,
        networkIsolation,
        childProcessContainment: 'unknown',
        desktopIsolation: 'private_desktop',
        restrictedTokenAttached: true,
        writeRestrictedFlagSet: true,
        writeRestrictedSemanticsProven: true,
      })
      expect(sandbox).not.toHaveProperty('source')
      expect(sandbox).not.toHaveProperty('childProcessesContained')
      expect(parseCommandExecutionSandboxDisplayLabels(sandbox)).toEqual(sandbox)
    },
  )

  it('strictly parses managed proxy isolation as enabled policy access through an offline account', () => {
    const sandbox = buildNativeWindowsSandboxDisplayLabels({
      sharedProfile: 'workspace-write',
      networkAccess: 'enabled',
      managedNetworkProxy: true,
      privateDesktopUsed: true,
      childProcessContainment: 'unknown',
      nativeSandboxVerified: true,
    })

    expect(sandbox).toMatchObject({
      networkBlocked: false,
      networkIsolation: 'managed_proxy_offline_account',
    })
    expect(parseCommandExecutionSandboxDisplayLabels(sandbox)).toEqual(sandbox)
    expect(parseCommandExecutionSandboxDisplayLabels({
      ...sandbox,
      networkBlocked: true,
    })).toBeUndefined()
  })

  it.each([
    ['read-only', 'restricted', 'environment_offline_controls'],
    ['workspace-write', 'enabled', 'enabled'],
  ] as const)(
    'strictly parses current %s unelevated projection with %s networking',
    (sharedProfile, networkAccess, networkIsolation) => {
      const sandbox = buildNativeWindowsUnelevatedSandboxDisplayLabels({
        sharedProfile,
        networkAccess,
        privateDesktopUsed: true,
        childProcessContainment: 'unknown',
        nativeSandboxVerified: true,
      })

      expect(sandbox).toMatchObject({
        backendKind: 'codex_native_windows_unelevated',
        osSandbox: true,
        networkBlocked: false,
        networkIsolation,
        childProcessContainment: 'unknown',
        desktopIsolation: 'private_desktop',
      })
      expect(parseCommandExecutionSandboxDisplayLabels(sandbox)).toEqual(sandbox)
    },
  )

  it('rejects an unelevated receipt that upgrades environment controls to a network block', () => {
    const sandbox = buildNativeWindowsUnelevatedSandboxDisplayLabels({
      sharedProfile: 'read-only',
      networkAccess: 'restricted',
      privateDesktopUsed: true,
      childProcessContainment: 'unknown',
      nativeSandboxVerified: true,
    })
    expect(parseCommandExecutionSandboxDisplayLabels({
      ...sandbox,
      networkBlocked: true,
    })).toBeUndefined()
    expect(parseCommandExecutionSandboxDisplayLabels({
      ...sandbox,
      networkIsolation: 'windows_firewall_offline_account',
    })).toBeUndefined()
  })

  it('rejects contradictory current native network and confinement labels', () => {
    const sandbox = buildNativeWindowsSandboxDisplayLabels({
      sharedProfile: 'workspace-write',
      networkAccess: 'restricted',
      privateDesktopUsed: true,
      childProcessContainment: 'contained',
      nativeSandboxVerified: true,
    })

    expect(parseCommandExecutionSandboxDisplayLabels({
      ...sandbox,
      networkBlocked: false,
    })).toBeUndefined()
    expect(parseCommandExecutionSandboxDisplayLabels({
      ...sandbox,
      networkIsolation: 'online_account',
    })).toBeUndefined()
    expect(parseCommandExecutionSandboxDisplayLabels({
      ...sandbox,
      writeRestrictedFlagSet: false,
    })).toBeUndefined()
    expect(parseCommandExecutionSandboxDisplayLabels({
      ...sandbox,
      childProcessContainment: 'unknown',
    })).toBeUndefined()
    expect(parseCommandExecutionSandboxDisplayLabels({
      ...sandbox,
      desktopIsolation: 'Default',
    })).toBeUndefined()
  })

  it('projects an explicit Winsta0\\Default selection without claiming private desktop isolation', () => {
    const sandbox = buildNativeWindowsSandboxDisplayLabels({
      sharedProfile: 'read-only',
      networkAccess: 'restricted',
      privateDesktopUsed: false,
      childProcessContainment: 'unknown',
      nativeSandboxVerified: true,
    })

    expect(sandbox.desktopIsolation).toBe('interactive_default_desktop')
    expect(parseCommandExecutionSandboxDisplayLabels(sandbox)).toEqual(sandbox)
  })

  it('rejects the retired serializable native_evidence provenance claim', () => {
    const sandbox = buildNativeWindowsSandboxDisplayLabels({
      sharedProfile: 'read-only',
      networkAccess: 'restricted',
      privateDesktopUsed: true,
      childProcessContainment: 'unknown',
      nativeSandboxVerified: true,
    })
    const forged = JSON.parse(JSON.stringify({
      ...sandbox,
      source: 'native_evidence',
    }))

    expect(parseCommandExecutionSandboxDisplayLabels(forged)).toBeUndefined()
    expect(buildCommandExecutionTypedRunnerResultProjection({
      capabilityName: 'run_command',
      result: {
        ok: true,
        status: 'completed',
        exitCode: 0,
        targetProcessSpawnState: 'started',
        targetProcessFinalStateKnown: true,
        sandbox: forged,
      },
    })?.sandboxDisplayLabels).toBeUndefined()
  })

  it('keeps legacy v1 native descendant-containment labels replayable', () => {
    const sandbox = buildNativeWindowsSandboxDisplayLabels({
      sharedProfile: 'read-only',
      networkAccess: 'restricted',
      privateDesktopUsed: true,
      childProcessContainment: 'contained',
      nativeSandboxVerified: true,
    })

    expect(sandbox).toMatchObject({
      childProcessContainment: 'contained',
      childProcessesContained: true,
    })
    expect(parseCommandExecutionSandboxDisplayLabels(sandbox)).toEqual(sandbox)
  })

  it('rejects a mismatched Host-policy profile instead of repairing it', () => {
    const sandbox = legacyHostPolicyReceipt('read-only')

    expect(parseCommandExecutionSandboxDisplayLabels({
      ...sandbox,
      filesystemIsolation: 'hbs_host_policy_workspace_write',
    })).toBeUndefined()
    expect(parseCommandExecutionSandboxDisplayLabels({
      ...sandbox,
      osSandbox: true,
    })).toBeUndefined()
  })

  it('rejects current, full-access, and historical label hybrids', () => {
    expect(parseCommandExecutionSandboxDisplayLabels({
      profile: 'windows-os-sandbox',
      sharedProfile: 'read-only',
      backendKind: 'windows_restricted_token_job_acl',
      status: 'unavailable',
      canFallbackToUnsandboxed: false,
      osSandbox: false,
      networkBlocked: false,
      networkIsolation: 'unavailable',
      filesystemIsolation: 'hbs_host_policy_read_only',
      childProcessContainment: 'unavailable',
    })).toBeUndefined()
    expect(parseCommandExecutionSandboxDisplayLabels({
      ...buildHostFullAccessDisplayLabels({ nativeJobContained: true }),
      filesystemIsolation: 'hbs_host_policy_workspace_write',
    })).toBeUndefined()
    expect(parseCommandExecutionSandboxDisplayLabels({
      profile: 'windows-os-sandbox',
      sharedProfile: 'read-only',
      backendKind: 'hbs_host_policy',
      status: 'unavailable',
      canFallbackToUnsandboxed: false,
      osSandbox: false,
      networkBlocked: false,
      networkIsolation: 'unavailable',
      filesystemIsolation: 'unavailable',
      childProcessContainment: 'unavailable',
    })).toBeUndefined()
  })
})

describe('personal command declarations', () => {
  const fixture: PersonalCommandAsset = {
    id: 'proof',
    scope: 'global',
    source: 'local',
    kind: 'personal-command',
    schemaVersion: 1,
    version: '1',
    name: '核对',
    aliases: ['校对'],
    parameters: [],
    input: 'arguments',
    output: 'draft',
    enabled: true,
    placements: ['slash', 'composer-bar'],
    triggers: ['manual'],
    action: { kind: 'template', template: '$ARGUMENTS' },
  }
  const context = { draft: 'private draft', selection: 'private selection' }

  it('preserves whitespace and literal parameter text when expanding exactly once', () => {
    const template = '$ARGUMENTS | $1 | $2 | ' + '$' + '{language}'
    const command = parsePersonalCommand({
      ...fixture,
      parameters: [
        { name: 'text', required: true },
        { name: 'language', default: '日语 $1' },
      ],
      action: { kind: 'template', template },
    })
    expect(expandPersonalCommand(command, '"$2 \n $ARGUMENTS"   ', context)).toBe(
      '"$2 \n $ARGUMENTS"    | $2 \n $ARGUMENTS | 日语 $1 | 日语 $1',
    )
    expect(() => expandPersonalCommand(command, '', context)).toThrow('text')
    expect(personalCommandId(command)).toBe('personal:profile:proof')
    expect(personalCommandId({ ...command, scope: 'workspace' })).toBe('personal:workspace:proof')
  })

  it('binds two independent aliases to the same explicit skill without copying content', () => {
    const action = { kind: 'skill', scope: 'workspace', skillId: 'kb reviews', template: '核对 $ARGUMENTS' }
    for (const id of ['review', 'proof']) {
      const command = parsePersonalCommand({ ...fixture, id, action })
      expect(expandPersonalCommand(command, '"/model" $1', context)).toBe(
        '/skill "@workspace/kb reviews" 核对 "/model" $1',
      )
    }
  })

  it.each([
    { action: { kind: 'shell', command: 'no' } },
    { action: { ...fixture.action, credential: 'secret' } },
    { action: { kind: 'host', id: 'plan' }, input: 'none', output: 'owner' },
    { action: { kind: 'host', id: 'cache' }, input: 'none', output: 'owner' },
    { scope: 'workspace', shareable: true },
    { input: 'draft', shareable: true },
    { output: 'submit', shareable: true },
    { input: 'selection', triggers: ['manual', 'schedule'] },
    { name: '' },
    { id: '../proof' },
    { aliases: ['profile:proof'] },
    { permissions: [] },
    { triggers: ['manual', 'event'] },
    { placements: [] },
    { parameters: [{ name: 'x' }, { name: 'x' }] },
    {
      action: { kind: 'automation', packageId: 'example', taskId: 'watch' },
      output: 'owner',
      input: 'none',
      triggers: ['manual', 'event'],
    },
  ])('rejects undeclared, unsafe or ineligible input %j', (patch) => {
    expect(() => parsePersonalCommand({ ...fixture, ...patch })).toThrow()
  })

  it('passes only explicit draft-only opt-ins to the plugin renderer', () => {
    const shared = { ...fixture, shareable: true }
    expect(() => sharedPersonalTemplate(fixture, 'x')).toThrow('未共享')
    expect(() => sharedPersonalTemplate({ ...shared, enabled: false }, 'x')).toThrow('停用')
    expect(sharedPersonalTemplate(shared, '$ARGUMENTS')).toBe('$ARGUMENTS')
    expect(() => sharedPersonalTemplate(shared, 'Bearer fixture')).toThrow('凭据')
    expect(() =>
      sharedPersonalTemplate(
        { ...shared, action: { kind: 'template', template: 'auth$ARGUMENTS' } },
        'orization: value',
      ),
    ).toThrow()
  })

  it.each([
    'C:\\Users\\owner',
    '/home/person/file',
    '\\\\server\\docs',
    'member@site.example',
    'sk-example',
    'token=value',
    'API KEY: value',
    'github_pat_secret',
    'hbs-extension://private',
    '-----BEGIN PRIVATE KEY-----',
    'accountId:value',
    '密钥：测试',
  ])('rejects private fields on shared templates, defaults and exported declarations: %s', (secret) => {
    expect(() => exportPersonalCommand({ ...fixture, description: secret })).toThrow()
    expect(() =>
      parsePersonalCommand({ ...fixture, shareable: true, parameters: [{ name: 'p', default: secret }] }),
    ).toThrow()
    expect(() =>
      parsePersonalCommand({ ...fixture, shareable: true, action: { kind: 'template', template: secret } }),
    ).toThrow()
  })

  it('drops device-local inspection IDs on export and import, and requires rebinding before activation', () => {
    const text = exportPersonalCommand({
      ...fixture,
      input: 'none',
      output: 'owner',
      triggers: ['manual', 'schedule'],
      action: { kind: 'automation', packageId: 'inspection', taskId: 'local-id' },
    })
    expect(text).not.toContain('local-id')
    const imported = importPersonalCommand(text.replace('"taskId": ""', '"taskId": "foreign"'), 'new', 'global')
    expect(imported.action).toEqual({ kind: 'automation', packageId: 'inspection', taskId: '' })
    expect(() => parsePersonalCommand({ ...imported, enabled: true })).toThrow('巡检计划')
  })

  it('exports symbolic capability references without authorization, input data, trigger grants or previous identity', () => {
    const json = exportPersonalCommand({
      ...fixture,
      action: { kind: 'capability', name: 'text.extract', version: 1 },
      output: 'owner',
      triggers: ['manual', 'schedule', 'event'],
    })
    const command = importPersonalCommand(json, 'new', 'workspace')
    expect(command).toMatchObject({
      id: 'new',
      enabled: false,
      scope: 'workspace',
      source: 'imported',
      triggers: ['manual'],
      action: { kind: 'capability', name: 'text.extract', version: 1 },
    })
    expect(() =>
      importPersonalCommand(JSON.stringify({ ...JSON.parse(json), grant: 'denied' }), 'new', 'global'),
    ).toThrow()
    const text = importPersonalCommand(exportPersonalCommand({ ...fixture, output: 'submit' }), 'new', 'global')
    expect(text.output).toBe('draft')
    const flow = importPersonalCommand(
      exportPersonalCommand({
        ...fixture,
        input: 'none',
        output: 'owner',
        action: { kind: 'workflow', operation: 'rerun', workflowId: 'secret' },
      }),
      'new',
      'global',
    )
    expect(flow.action).toMatchObject({ workflowId: '' })
    expect(() => parsePersonalCommand({ ...flow, enabled: true })).toThrow('工作流')
  })
})

describe('command identity, layout and intent', () => {
  const item: CommandDefinition = {
    id: 'personal:profile:hello',
    source: 'personal',
    revision: '1',
    label: '问好',
    triggers: ['button', 'slash'],
    input: 'draft',
    effects: ['draft'],
    defaultPlace: 'menu',
  }
  const target: CommandTarget = { surface: 'main', object: 'chat1', revision: 1, document: {} }

  it.each(['zh-CN', 'en-US'] as const)('removes retired actions from the %s directory and saved layouts', locale => {
    const entries = localizeComposerCommands(createTranslator(locale)).map(commandInfo)
    const directory = commandDirectory(entries)
    expect(directory.resolve('composer.cache')).toBeUndefined()
    const layout = parseCommandLayout([{ scope: 'main', items: [{ id: 'composer.cache', place: 'bar' }] }])
    expect(projectLayout(entries, layout, ['main']).some(item => item.id === 'composer.cache')).toBe(false)
  })

  it('does no work during planning, shares a single failed attempt and does not confer scheduling rights', async () => {
    const directory = commandDirectory([item])
    const bill = vi.fn(async () => {
      throw new Error('unknown outcome')
    })
    const intent = directory.prepare(item.id, 'button', target)!
    expect(directory.prepare(item.id, 'schedule', target)).toBeNull()
    expect(intent.descriptor).toBe(item)
    expect(bill).not.toHaveBeenCalled()
    const commit = () => intent.commit(() => ({ ...directory, target }), bill)
    const first = commit()
    expect(commit()).toBe(first)
    await expect(first).rejects.toThrow('unknown outcome')
    expect(bill).toHaveBeenCalledOnce()
  })

  it.each([{ surface: 'side' }, { revision: 2 }, { object: 'chat2' }, { document: {} }])(
    'rejects target drift %j before or during execution',
    async (change) => {
      const directory = commandDirectory([item])
      let live = target
      const current = () => ({ ...directory, target: live })
      const intent = directory.prepare(item.id, 'slash', target)!
      const result = vi.fn()
      const started = intent.commit(current, async (valid) => {
        await Promise.resolve()
        if (valid()) result()
      })
      live = { ...target, ...change }
      await started
      await expect(directory.prepare(item.id, 'slash', target)!.commit(current, result)).rejects.toThrow()
      expect(result).not.toHaveBeenCalled()
    },
  )

  it('rejects replacement owners, unknown commands and duplicate identities', async () => {
    const directory = commandDirectory([item])
    for (const choices of [[], [item, item], [{ ...item, revision: '2' }]]) {
      const run = vi.fn()
      await expect(
        directory.prepare(item.id, 'slash', target)!.commit(() => ({ ...commandDirectory(choices), target }), run),
      ).rejects.toThrow()
      expect(run).not.toHaveBeenCalled()
    }
  })

  it('preserves user order and hidden preferences across unload while isolating workspaces and temporary overrides', () => {
    const second = { ...item, id: 'composer.predict', defaultPlace: 'bar' as const }
    const layout = parseCommandLayout(
      [
        {
          scope: 'main@A',
          items: [{ id: item.id, place: 'hidden', shortcut: 'Ctrl+Alt+Y' }],
          order: [second.id, item.id],
        },
        { scope: 'side@A', items: [{ id: item.id, place: 'bar' }] },
        { scope: 'session:side:s', items: [{ id: item.id, place: 'menu' }] },
      ],
      true,
    )
    const project = (scope: string, ws: string, id?: string) =>
      projectLayout([item, second], layout, layoutScopes(scope, ws, id))
    expect(projectLayout([second], layout, layoutScopes('main', 'A'))).toHaveLength(1)
    expect(project('main', 'A')[1]).toMatchObject({ id: item.id, place: 'hidden', shortcut: 'Ctrl+Alt+Y' })
    expect(project('side', 'A')[1].place).toBe('bar')
    expect(project('side', 'A', 's')[1].place).toBe('menu')
    for (const surface of ['secretary', 'plugin:test', 'main']) expect(project(surface, 'B')[0].place).toBe('menu')
    expect(() => parseCommandLayout(layout)).toThrow()
    expect(() =>
      parseCommandLayout([{ scope: 'main', items: [{ id: item.id, place: 'menu', grant: true }] }]),
    ).toThrow()
    expect(() => parseCommandLayout([{ scope: 'main', items: [{ id: item.id, shortcut: 'Y' }] }])).toThrow()
  })

  it('keeps placement but not shortcuts after reinstall', () => {
    const plugin = { ...item, id: 'action:translate:open', installation: 'first' }
    const layers = parseCommandLayout([
      { scope: 'main', items: [{ id: plugin.id, place: 'bar', shortcut: 'Ctrl+Alt+Y', installation: 'first' }] },
    ])
    expect(projectLayout([plugin], layers, ['main'])[0].shortcut).toBe('Ctrl+Alt+Y')
    expect(projectLayout([{ ...plugin, installation: 'second' }], layers, ['main'])[0]).toMatchObject({
      place: 'bar',
      shortcut: '',
    })
  })

  it('normalizes personal aliases without stealing host names or matching ambiguous owners', () => {
    const base = localizeComposerCommands(createTranslator('zh-CN'))
    const extra = {
      id: item.id,
      label: item.label,
      source: '个人',
      name: '/' + item.id,
      desc: '',
      aliases: ['问好', 'predict', '预测', 'cache', '缓存', '缓存维护', 'cache stop'],
      d: '',
      d2: '',
      definition: item,
    }
    const one = withCommandContributions(base, [extra])
    expect(parseComposerCommand('／问好 “一段”', one)?.command.id).toBe(item.id)
    expect(parseComposerCommand('/预测', one)?.command.id).toBe('predict')
    for (const name of ['/缓存 stop', '/缓存维护', '/ＣＡＣＨＥ status', '/cache stop']) {
      expect(parseComposerCommand(name, one)).toBeNull()
    }
    expect(parseComposerCommand('/plan', one)).toBeNull()
    const both = withCommandContributions(base, [
      extra,
      { ...extra, id: 'personal:workspace:other', name: '/personal:workspace:other' },
    ])
    expect(parseComposerCommand('／问好', both)).toBeNull()
    expect(parseComposerCommand('/' + item.id, both)?.command.id).toBe(item.id)
  })
})

describe('localized composer commands', () => {
  const zh = localizeComposerCommands(createTranslator('zh-CN'))
  const en = localizeComposerCommands(createTranslator('en-US'))

  it.each([
    ['/压', 'compact'], ['/COM', 'compact'], ['／ＣＯＭ', 'compact'],
    ['/配', 'config'], ['/打开 设置', 'config'], ['/账本', 'context'], ['/计费', 'usage'],
  ])('finds %s by standard name, localized name, alias or description', (input, id) => {
    expect(matchComposerCommands(zh, readComposerCommandQuery(input)!)[0].id).toBe(id)
  })

  it('keeps incomplete selectors editable and splits exactly one separator from the command body', () => {
    const pill = (value: string) => leadingComposerCommand(parseComposerCommand(value, zh))
    expect(pill('/压缩 ')).toMatchObject({ prefix: '/compact ', body: '' })
    expect(pill('/目标  迁移')).toMatchObject({ prefix: '/goal ', body: ' 迁移' })
    expect(pill('/skill @workspace/test')).toBeNull()
    expect(pill('/skill "@workspace/partial')).toBeNull()
    expect(pill('/技能 "@workspace/a b" \n任务')).toMatchObject({ id: 'skill', scope: 'workspace', selector: 'a b', body: '\n任务' })
  })

  it('retains saved Explain shortcuts without a skill or any automatic send', () => {
    const commands = zh.map(commandInfo)
    const layout = [{ scope: 'main', order: ['skill:system:explain'],
      items: [{ id: 'skill:system:explain', place: 'bar' as const, shortcut: 'Ctrl+Alt+Y' }] }]
    expect(projectLayout(commands, layout, ['main'])[0]).toMatchObject({
      id: 'composer.explain', place: 'bar', shortcut: 'Ctrl+Alt+Y', effects: ['draft'],
    })
  })

  it('accepts English labels with spaces while retaining standard commands', () => {
    expect(matchComposerCommands(en, 'usage and bill')[0].id).toBe('usage')
    expect(matchComposerCommands(en, 'SETT')[0].id).toBe('config')
    expect(parseComposerCommand('/file tree', en)?.command.id).toBe('files')
    for (const commands of [zh, en]) {
      for (const command of commands) {
        expect(parseComposerCommand(command.name.toUpperCase(), commands)?.command.id).toBe(command.id)
        expect(parseComposerCommand(`/${command.label}`, commands)?.command.id).toBe(command.id)
      }
    }
  })

  it('only normalizes the command prefix, preserving selector and task bytes', () => {
    const args = '  "@profile/中文 Skill"\tKeep ＡＢＣ and /目标\n  "Quoted" task'
    expect(parseComposerCommand(`  ／技能${args}`, zh)).toMatchObject({ command: { id: 'skill' }, args, canonicalText: `  /skill${args}` })
    expect(parseComposerCommand('/目标\n\n保留正文', zh)).toMatchObject({ command: { id: 'goal' }, args: '\n\n保留正文' })
    const wideSkill = parseComposerCommand('／技能　@profile/中文　保留任务 Ａ', zh)!
    expect(parseChatSkillCommand(wideSkill.canonicalText)).toEqual({ selector: '中文', scope: 'profile', task: '保留任务 Ａ' })
    for (const text of ['请使用 /目标 完成工作', '/goals task', '/terminal.txt', 'C:/files', '/未定义正文']) {
      expect(parseComposerCommand(text, zh)).toBeNull()
    }
    expect(readComposerCommandQuery('/目标\n正文')).toBeNull()
    expect(parseComposerCommand('/打开设置', zh)).toBeNull()
  })

  it('uses translator-supplied vocabulary without hardcoding a supported language into matching', () => {
    const translations: Partial<Record<TranslationKey, string>> = {
      'composer.command.goal.label': 'Définir objectif',
      'composer.command.goal.aliases': 'objectif principal|but',
      'composer.command.compact.label': 'Résumer',
      'composer.command.compact.aliases': 'alléger',
    }
    const catalog = localizeComposerCommands(key => translations[key] ?? createTranslator('en-US')(key))
    expect(matchComposerCommands(catalog, 'ALLE\u0301')[0].id).toBe('compact')
    const body = '  Résoudre Ａ\nKeep Case'
    expect(parseComposerCommand(`/DE\u0301FINIR\tOBJECTIF${body}`, catalog)).toMatchObject({ command: { id: 'goal' }, args: body, canonicalText: `/goal${body}` })
    expect(parseComposerCommand('/objectif principal tâche', catalog)?.args).toBe(' tâche')
    expect(parseComposerCommand('/goal task', catalog)?.command.id).toBe('goal')
  })

  it('keeps canonical identities authoritative and leaves ambiguous localized prefixes to the picker', () => {
    const catalog = zh.map(command => ['goal', 'skill'].includes(command.id) ? { ...command, aliases: ['相同名称', 'compact'] } : command)
    expect(parseComposerCommand('/相同名称 task', catalog)).toBeNull()
    expect(matchComposerCommands(catalog, '相同名称').map(command => command.id)).toEqual(['goal', 'skill'])
    expect(parseComposerCommand('/compact', catalog)?.command.id).toBe('compact')
    expect(matchComposerCommands(catalog, 'compact')[0].id).toBe('compact')
  })

  it('reserves builtins, both locales and all qualified names before allocating plugin shortcuts', () => {
    const plugin = (packageId: string, ids: string[]): InstalledExtension => ({
      packageId,
      id: `install-${packageId}`,
      name: packageId,
      enabled: true,
      version: '1',
      source: 'local',
      installedAt: '',
      contributes: {
        actions: [],
        apps: [],
        themes: [],
        settings: [],
        slashCommands: ids.map(id => ({
          id,
          label: 'Searchable label',
          aliases: id === 'shared' ? ['both', 'shared'] : [],
          action: { type: 'prompt-template', template: 'text' },
        })),
      },
      settings: {},
      bundledCapabilities: { skills: false, mcp: false },
    })
    const first = plugin('first', ['help', '说明', 'preferences', 'shared', 'second:shared', 'unique'])
    const second = plugin('second', ['shared', 'unique-alias'])
    const catalog = localizeComposerCommands(createTranslator('zh-CN'), [first, second])
    const id = (query: string) => parseComposerCommand(query, catalog)?.command.id
    expect(id('/help')).toBe('help')
    expect(id('/说明')).toBe('help')
    expect(id('/preferences')).toBeUndefined()
    expect(id('/first:preferences')).toBe('first:preferences')
    expect(id('/searchable label')).toBeUndefined()
    expect(id('/shared')).toBeUndefined()
    expect(id('/both arg')).toBeUndefined()
    expect(id('/first:shared arg')).toBe('first:shared')
    expect(id('/second:shared arg')).toBe('second:shared')
    expect(id('/first:second:shared')).toBe('first:second:shared')
    expect(id('／ＵＮＩＱＵＥ')).toBe('first:unique')
    expect(matchComposerCommands(catalog, 'Searchable label').length).toBeGreaterThan(1)
    const remaining = localizeComposerCommands(createTranslator('en-US'), [first, { ...second, enabled: false }])
    expect(parseComposerCommand('/both abc', remaining)).toMatchObject({ command: { id: 'first:shared' }, args: ' abc' })
    expect(parseComposerCommand('/second:unique-alias', remaining)).toBeNull()
  })

  it('expands raw and positional arguments once, keeping quoted words, internal spacing and literal dollar text', () => {
    const args = '"two words"\t\t"" three\n$1  '
    expect(expandComposerCommandTemplate('$ARGUMENTS|$1|$2|$3|$4|$9|$10', args))
      .toBe(`${args}|two words||three|$1||$10`)
  })
})

describe('command display classification without changing authorization', () => {
  it.each([
    ['Get-Content "a b.md" -TotalCount 20', 'powershell', 'read', 'a b.md'],
    ["rg -n 'needle' src | head -n 20", 'bash', 'search', 'needle'],
    ['rg --files | Select-Object -First 5', 'pwsh', 'list', undefined],
    ["sed -n '2,8p' file.txt", 'bash', 'read', 'file.txt'],
    ['git -C repo log --oneline', 'powershell', 'read', 'git log'],
    ['Get-ChildItem src -Recurse', 'powershell', 'list', 'src'],
    ['find . -name "*.ts"', 'bash', 'list', '.'],
    ['find "hello" file.txt', 'cmd', 'search', 'hello'],
  ])('classifies %s using its shell', (command, shell, kind, target) => {
    expect(classifyCommandForDisplay(command, shell)).toMatchObject({ kind, ...(target ? { target } : {}) })
  })

  it.each([
    'rg needle | xargs rm', 'cat file.txt > changed.txt', 'cat file.txt; Remove-Item other.txt',
    'git diff --output=changes.patch', 'rg --pre=mutate needle', 'sed -n "1p;w output" file',
    'Get-Content $(Remove-Item file)', 'Get-Content "$((Remove-Item file))"', 'find . -delete',
    'find . -exec rm {} +', 'cat file | mystery', 'git -c core.pager=mutate log', 'echo hi', 'cat file |',
  ])('keeps a compound, effectful or unknown command generic: %s', (command) => {
    expect(classifyCommandForDisplay(command, command.startsWith('find') ? 'bash' : 'powershell').kind).toBe('command')
  })

  it('does not apply PowerShell commands to another shell', () => {
    expect(classifyCommandForDisplay('Get-Content file', 'bash').kind).toBe('command')
    expect(classifyCommandForDisplay('type cat', 'bash').kind).toBe('command')
  })
})
