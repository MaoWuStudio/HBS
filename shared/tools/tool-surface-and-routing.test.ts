// SPDX-License-Identifier: MPL-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resolveProviderHostedToolCandidate, type ProviderHostedToolCandidate, type ProviderHostedToolSupport } from '../providers/providerHostedTools'
import type { RuntimeCapabilityEntry } from '../runtime/runtimeCapability'
import { createBuiltinCapability, projectEnvironmentMcpRuntimeCapabilities } from '../runtime/runtimeCapabilityRegistry'
import { TODO_WRITE_TOOL_NAME } from '../runtime/runtimeTodoContracts'
import { CANONICAL_TOOL_REGISTRY } from './canonicalToolRegistry'
import {
  classifyRuntimeToolActionKind,
  isReadOnlyMcpCapabilityForParallelExecution,
  resetRuntimeCapabilityActionKindFallbackDiagnosticsForTests,
  RUNTIME_CAPABILITY_FALLBACK_DIAGNOSTIC_KEY_LIMIT,
} from './runtimeCapabilityActionClassifier'
import {
  buildRuntimeCommandSurface,
  sanitizeRuntimeCommandSurfaceCapabilityEntry,
} from './runtimeCommandSurface'
import {
  compileRuntimeToolSurface,
  type RuntimeToolSurfaceScenario,
} from './runtimeToolSurfaceCompiler'
import {
  compileToolExecutionPlan,
  HOSTED_SEARCH_AUTO_SELECTION,
  isToolExcludedByExecutionPlan,
  normalizeWebSearchExecutionPreference,
  resolveWebSearchExecutionPreference,
  WEB_SEARCH_EXECUTION_COMPATIBILITY_FALLBACK,
  type ToolExecutionPlanInput,
  type WebSearchExecutionPreference,
} from './toolExecutionPlan'
import {
  createToolSurfaceEntryContext,
  normalizeToolSurfaceEntryContext,
  resolveToolSurfaceScenarioActivation,
} from './toolSurfaceScenarioActivation'

describe('mounted MCP declarations', () => {
  const capabilities = (source: 'local' | 'imported', readOnlyHint?: boolean, toolNames = ['read_note']) => projectEnvironmentMcpRuntimeCapabilities({
    asset: {
      id: 'notes',
      kind: 'mcp-server',
      schemaVersion: 1,
      version: '1',
      name: 'Notes',
      source,
      scope: 'global',
      enabled: true,
      transport: 'http',
      url: 'https://notes.example.org/mcp',
    },
    manifestPath: '/profile/notes/server.json',
    inspection: {
      checkedAt: new Date(0).toISOString(),
      ok: true,
      status: 'ok',
      durationMs: 0,
      discoveredTools: toolNames.map(name => ({
        name,
        inputSchema: { type: 'object' },
        ...(readOnlyHint === undefined ? {} : { annotations: { readOnlyHint, openWorldHint: !readOnlyHint, destructiveHint: !readOnlyHint } }),
      })),
      discoveredResources: [],
      discoveredPrompts: [],
      errors: [],
    },
  })

  it('exposes mounted local and package tools regardless of read-only, write or missing annotations', () => {
    for (const [source, readOnly] of [['local', true], ['imported', true], ['local', false], ['imported', false], ['imported', undefined]] as const) {
      const entries = capabilities(source, readOnly)
      expect(entries[0]!.actionKind).toBe('mcp')
      const surface = compileRuntimeToolSurface({ requestedAllowedToolsSource: 'profile-default', requestedAllowedTools: [], capabilityEntries: entries })
      expect(surface.executableToolNames).toContain('read_note')
    }
  })

  it('does not silently truncate explicitly mounted declarations at the former 16 or 24 tool limits', () => {
    const names = Array.from({ length: 32 }, (_, index) => `notes_${index}`)
    const surface = compileRuntimeToolSurface({ capabilityEntries: capabilities('imported', false, names) })
    expect(surface.executableToolNames).toEqual(names)
    expect(surface.allowedTools).toEqual(expect.arrayContaining(names))
  })

  it('keeps disabled, unmounted and unavailable tools out of the surface', () => {
    const [entry] = capabilities('imported', false)
    for (const unavailable of [
      { ...entry!, enabled: false },
      { ...entry!, mounted: false },
      { ...entry!, audit: { ...entry!.audit, executable: false } },
    ]) {
      const surface = compileRuntimeToolSurface({ capabilityEntries: [unavailable] })
      expect(surface.allowedTools).not.toContain(entry!.name)
      expect(surface.executableToolNames).toEqual([])
    }
  })

  it('honors the tools source switch and caller-owned scope without treating profile defaults as an MCP allowlist', () => {
    const entries = capabilities('imported', false, ['read_note', 'write_note'])
    expect(compileRuntimeToolSurface({ toolsSourceEnabled: false, capabilityEntries: entries }).allowedTools).toEqual([])
    const explicit = compileRuntimeToolSurface({ requestedAllowedToolsSource: 'explicit-caller', requestedAllowedTools: ['read_note'], capabilityEntries: entries })
    expect(explicit.allowedTools).toEqual(['read_note'])
    expect(explicit.executableToolNames).toEqual(['read_note'])
    expect(compileRuntimeToolSurface({ requestedAllowedToolsSource: 'explicit-caller', requestedAllowedTools: [], capabilityEntries: entries }).allowedTools).toEqual([])
  })
})

describe('runtime tool surface progress utility', () => {
  it.each(['generate_image', 'generate_video', 'generate_audio', 'generate_3d'])('projects admitted %s without bypassing profile or caller restrictions', name => {
    const entry = createBuiltinCapability(name)
    const both = { requestedAllowedToolsSource: 'profile-default' as const, requestedAllowedTools: [name], capabilityEntries: [entry] }
    expect(compileRuntimeToolSurface(both).executableToolNames).toContain(name)
    expect(compileRuntimeToolSurface({ capabilityEntries: [entry] }).executableToolNames).toContain(name)
    expect(compileRuntimeToolSurface({ ...both, requestedAllowedTools: [] }).executableToolNames).not.toContain(name)
    expect(compileRuntimeToolSurface({ ...both, requestedAllowedToolsSource: 'explicit-caller', requestedAllowedTools: ['file_read'] })
      .executableToolNames).not.toContain(name)
    expect(compileRuntimeToolSurface({ ...both, capabilityEntries: [{ ...entry, mounted: false }] }).visibleToolNames).not.toContain(name)
  })

  it('exposes live_watch only inside the admitted tool surface', () => {
    const watch = createBuiltinCapability('live_watch')
    expect(compileRuntimeToolSurface({ capabilityEntries: [watch] }).executableToolNames).toContain('live_watch')
    expect(compileRuntimeToolSurface({ capabilityEntries: [watch], requestedAllowedToolsSource: 'explicit-caller',
      requestedAllowedTools: ['browser'] }).executableToolNames).not.toContain('live_watch')
    expect(compileRuntimeToolSurface({ capabilityEntries: [{ ...watch, enabled: false }] }).executableToolNames).not.toContain('live_watch')
  })

  it('keeps installed browser control and its presentation companion in the ordinary profile surface', () => {
    const entries = ['browser', 'present_browser'].map(name => createBuiltinCapability(name))
    const surface = compileRuntimeToolSurface({ requestedAllowedToolsSource: 'profile-default', requestedAllowedTools: ['browser', 'present_browser'], capabilityEntries: entries })
    expect(surface.executableToolNames).toEqual(expect.arrayContaining(['browser', 'present_browser']))
    expect(compileRuntimeToolSurface({ requestedAllowedToolsSource: 'profile-default', requestedAllowedTools: ['browser', 'present_browser'], capabilityEntries: entries.map(entry => ({ ...entry, enabled: false })) }).executableToolNames).toEqual([])
  })

  it.each<RuntimeToolSurfaceScenario>([
    'coding',
    'read-only-investigation',
    'implementation',
    'command-verification',
    'plan-mode',
  ])('mounts todo_write by default for the %s scenario', (scenario) => {
    const surface = compileRuntimeToolSurface({ scenario })

    expect(surface.allowedTools).toContain(TODO_WRITE_TOOL_NAME)
    expect(surface.visibleToolNames).toContain(TODO_WRITE_TOOL_NAME)
  })

  it('restores the core progress utility when an old profile default omitted it', () => {
    const surface = compileRuntimeToolSurface({
      scenario: 'coding',
      requestedAllowedToolsSource: 'profile-default',
      requestedAllowedTools: ['file_read', 'glob_files', 'search_files'],
    })

    expect(surface.allowedTools).toContain(TODO_WRITE_TOOL_NAME)
  })

  it('still honors a caller-owned hard allowlist that intentionally omits it', () => {
    const surface = compileRuntimeToolSurface({
      scenario: 'coding',
      requestedAllowedToolsSource: 'explicit-caller',
      requestedAllowedTools: ['file_read'],
    })

    expect(surface.allowedTools).not.toContain(TODO_WRITE_TOOL_NAME)
  })
})

describe('runtime tool surface profile selection', () => {
  const profileSelectedTools = [
    'file_read',
    'file_write',
    'file_edit',
    'file_delete',
    'file_move',
    'glob_files',
    'search_files',
    'run_command',
    'task_output',
    'view_image',
    'web_fetch',
    'web_search',
    'ask_user_question',
    TODO_WRITE_TOOL_NAME,
  ]

  it('narrows a broad profile tool selection to the normal coding surface', () => {
    const surface = compileRuntimeToolSurface({
      scenario: 'coding',
      requestedAllowedToolsSource: 'profile-default',
      requestedAllowedTools: profileSelectedTools,
      capabilityEntries: [
        createBuiltinCapability('file_delete'),
        createBuiltinCapability('file_move'),
        createBuiltinCapability('file_rename'),
        createBuiltinCapability('task_output'),
      ],
    })

    expect(surface.allowedTools).toEqual([
      'file_read',
      'file_write',
      'file_edit',
      'glob_files',
      'search_files',
      'run_command',
      'task_output',
      'ask_user_question',
      TODO_WRITE_TOOL_NAME,
      'file_delete',
      'file_move',
    ])
    expect(surface.allowedTools).toContain('task_output')
  })

  it('does not turn coding-surface exposure into workspace mutation authority', () => {
    const unavailableDelete = {
      ...createBuiltinCapability('file_delete'),
      enabled: false,
    }
    const unavailableMove = {
      ...createBuiltinCapability('file_move'),
      mounted: false,
    }
    const unavailableRename = {
      ...createBuiltinCapability('file_rename'),
      audit: {
        ...createBuiltinCapability('file_rename').audit,
        executable: false,
        state: 'unsupported' as const,
      },
    }

    const surface = compileRuntimeToolSurface({
      scenario: 'coding',
      capabilityEntries: [unavailableDelete, unavailableMove, unavailableRename],
    })

    expect(surface.allowedTools.filter((toolName) => [
      'file_delete',
      'file_move',
    ].includes(toolName))).toEqual([])
    expect(surface.executableToolNames).toEqual([])
  })

  it('does not turn an explicitly empty profile tool selection into the default surface', () => {
    const surface = compileRuntimeToolSurface({
      scenario: 'coding',
      requestedAllowedToolsSource: 'profile-default',
      requestedAllowedTools: [],
    })

    expect(surface.allowedTools).toEqual([TODO_WRITE_TOOL_NAME])
  })

  it('keeps task_output available for an already backgrounded command', () => {
    const surface = compileRuntimeToolSurface({
      scenario: 'coding',
      backgroundTaskAvailable: true,
      requestedAllowedToolsSource: 'profile-default',
      requestedAllowedTools: profileSelectedTools,
      capabilityEntries: [createBuiltinCapability('task_output')],
    })

    expect(surface.allowedTools).toContain('task_output')
    expect(surface.executableToolNames).toContain('task_output')
  })

  it.each(['ui-default', 'profile-default', 'session-stale'] as const)(
    'pairs commands and continuation on the first %s turn even with an older selection',
    (source) => {
      const surface = compileRuntimeToolSurface({
        requestedAllowedToolsSource: source,
        requestedAllowedTools: ['run_command'],
        capabilityEntries: ['run_command', 'task_output'].map(name => createBuiltinCapability(name)),
      })
      expect(surface.executableToolNames).toEqual(['run_command', 'task_output'])
    },
  )

  it('preserves an explicit caller scope and never mounts an unavailable continuation', () => {
    const entries = ['run_command', 'task_output'].map(name => createBuiltinCapability(name))
    const explicit = compileRuntimeToolSurface({
      requestedAllowedToolsSource: 'explicit-caller',
      requestedAllowedTools: ['run_command'],
      capabilityEntries: entries,
    })
    expect(explicit.executableToolNames).toEqual(['run_command'])
    const unavailable = compileRuntimeToolSurface({
      capabilityEntries: [entries[0]!, { ...entries[1]!, mounted: false }],
    })
    expect(unavailable.allowedTools).not.toContain('task_output')
  })

  it('adds independently callable image and network tools without replacing the coding surface', () => {
    const surface = compileRuntimeToolSurface({
      scenario: 'coding',
      backgroundTaskAvailable: true,
      requestedAllowedToolsSource: 'profile-default',
      requestedAllowedTools: profileSelectedTools,
      capabilityEntries: [
        createBuiltinCapability('task_output'),
        createBuiltinCapability('view_image'),
        createBuiltinCapability('web_fetch'),
        createBuiltinCapability('web_search'),
      ],
    })

    expect(surface.allowedTools).toEqual(expect.arrayContaining([
      'file_read',
      'file_edit',
      'run_command',
      'task_output',
      'view_image',
      'web_fetch',
      'web_search',
    ]))
  })

  it('does not infer unavailable optional tools from profile selection alone', () => {
    const surface = compileRuntimeToolSurface({
      scenario: 'coding',
      requestedAllowedToolsSource: 'profile-default',
      requestedAllowedTools: profileSelectedTools,
      capabilityEntries: [createBuiltinCapability('web_fetch')],
    })

    expect(surface.allowedTools).toContain('web_fetch')
    expect(surface.allowedTools).not.toContain('view_image')
    expect(surface.allowedTools).not.toContain('web_search')
  })
})

describe('canonical tool registry invariants', () => {
  it('never exposes a model-visible canonical tool without a schema', () => {
    expect(CANONICAL_TOOL_REGISTRY.filter((entry) => (
      entry.exposure === 'model-visible' && entry.schema === null
    ))).toEqual([])
  })
})

describe('runtime capability action classifier', () => {
  type DiagnosticHost = {
    process?: { env?: Record<string, string | undefined> }
    console?: { warn(message: string): void }
  }

  const diagnosticHost = globalThis as unknown as DiagnosticHost
  let previousDiagnosticsValue: string | undefined

  function mcpCapability(input: {
    name: string
    actionKind: RuntimeCapabilityEntry['actionKind']
  }): RuntimeCapabilityEntry {
    return {
      id: `mcp:${input.name}`,
      kind: 'mcp.tool',
      name: input.name,
      actionKind: input.actionKind,
      sourceRef: { kind: 'mcp-server', id: 'server', name: 'server' },
      enabled: true,
      mounted: true,
      risk: 'low',
      trust: 'local',
      workspaceScoped: true,
      labels: ['read-only'],
      audit: {
        inspectable: true,
        executable: true,
        state: 'ready',
        reason: 'test',
        warnings: [],
      },
    }
  }

  beforeEach(() => {
    previousDiagnosticsValue = diagnosticHost.process?.env?.HBS_RUNTIME_CAPABILITY_ACTION_KIND_DIAGNOSTICS
    if (diagnosticHost.process?.env) {
      diagnosticHost.process.env.HBS_RUNTIME_CAPABILITY_ACTION_KIND_DIAGNOSTICS = '1'
    }
    resetRuntimeCapabilityActionKindFallbackDiagnosticsForTests()
  })

  afterEach(() => {
    if (diagnosticHost.process?.env) {
      if (previousDiagnosticsValue === undefined) {
        delete diagnosticHost.process.env.HBS_RUNTIME_CAPABILITY_ACTION_KIND_DIAGNOSTICS
      } else {
        diagnosticHost.process.env.HBS_RUNTIME_CAPABILITY_ACTION_KIND_DIAGNOSTICS = previousDiagnosticsValue
      }
    }
    vi.restoreAllMocks()
  })

  it('prefers a declared action kind over the builtin catalog', () => {
    expect(classifyRuntimeToolActionKind({
      kind: 'builtin.tool',
      name: 'file_read',
      actionKind: 'write',
    })).toBe('write')
  })

  it.each([
    ['file_read', 'read'],
    ['run_command', 'command'],
    ['task_output', 'read'],
    ['todo_write', 'read'],
    ['web_fetch', 'network'],
  ] as const)('uses exact canonical registry metadata for %s', (name, expected) => {
    expect(classifyRuntimeToolActionKind({ kind: 'builtin.tool', name })).toBe(expected)
  })

  it('fails a present but invalid declaration into the existing conservative fallback', () => {
    expect(classifyRuntimeToolActionKind({
      kind: 'builtin.tool',
      name: 'file_read',
      actionKind: 'invalid' as never,
    })).toBe('command')
    expect(classifyRuntimeToolActionKind({
      kind: 'mcp.tool',
      name: 'server.read_item',
      actionKind: 'invalid' as never,
    })).toBe('mcp')
  })

  it('does not infer MCP read access from names or labels', () => {
    expect(classifyRuntimeToolActionKind({
      kind: 'mcp.tool',
      name: 'server.read_item',
    })).toBe('mcp')
    expect(classifyRuntimeToolActionKind({
      kind: 'mcp.tool',
      name: 'server.mutate_item',
      labels: ['write'],
    })).toBe('mcp')
    expect(classifyRuntimeToolActionKind({
      kind: 'mcp.tool',
      name: 'server.search_item',
      labels: ['read-only'],
    })).toBe('mcp')
  })

  it('does not infer non-canonical actions from names or labels', () => {
    expect(classifyRuntimeToolActionKind({
      kind: 'builtin.tool',
      name: 'custom.list_records',
      labels: ['read-only'],
    })).toBe('command')
    expect(classifyRuntimeToolActionKind({
      kind: 'builtin.tool',
      name: 'FILE_READ',
    })).toBe('command')
  })

  it('uses declared MCP metadata rather than words in the tool name for parallel execution', () => {
    expect(isReadOnlyMcpCapabilityForParallelExecution(mcpCapability({
      name: 'server.delete_everything',
      actionKind: 'read',
    }))).toBe(true)
    expect(isReadOnlyMcpCapabilityForParallelExecution(mcpCapability({
      name: 'server.read_records',
      actionKind: 'mcp',
    }))).toBe(false)
  })

  it('emits a conservative fallback warning once per diagnostic key', () => {
    const warn = diagnosticHost.console
      ? vi.spyOn(diagnosticHost.console, 'warn').mockImplementation(() => {})
      : null
    const input = { kind: 'builtin.tool' as const, name: 'unknown_tool' }

    classifyRuntimeToolActionKind(input)
    classifyRuntimeToolActionKind(input)

    expect(warn).not.toBeNull()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(
      '[runtime-capability] capability "unknown_tool" could not resolve a valid actionKind; using conservative fallback "command".',
    )
  })

  it('bounds more than 300 arbitrary diagnostic keys and evicts the least recently used', () => {
    const warn = diagnosticHost.console
      ? vi.spyOn(diagnosticHost.console, 'warn').mockImplementation(() => {})
      : null
    const totalKeys = RUNTIME_CAPABILITY_FALLBACK_DIAGNOSTIC_KEY_LIMIT + 64

    for (let index = 0; index < totalKeys; index += 1) {
      classifyRuntimeToolActionKind({
        kind: 'builtin.tool',
        name: `external-tool-${index}`,
      })
    }
    classifyRuntimeToolActionKind({
      kind: 'builtin.tool',
      name: `external-tool-${totalKeys - 1}`,
    })
    classifyRuntimeToolActionKind({
      kind: 'builtin.tool',
      name: 'external-tool-0',
    })

    expect(warn).not.toBeNull()
    expect(warn).toHaveBeenCalledTimes(totalKeys + 1)
  })

  it('does not retain diagnostic keys while diagnostics are disabled', () => {
    const warn = diagnosticHost.console
      ? vi.spyOn(diagnosticHost.console, 'warn').mockImplementation(() => {})
      : null
    if (diagnosticHost.process?.env) {
      diagnosticHost.process.env.HBS_RUNTIME_CAPABILITY_ACTION_KIND_DIAGNOSTICS = '0'
    }
    for (let index = 0; index < 320; index += 1) {
      classifyRuntimeToolActionKind({
        kind: 'mcp.tool',
        name: `server.dynamic_${index}`,
      })
    }
    expect(warn).not.toBeNull()
    expect(warn).not.toHaveBeenCalled()

    if (diagnosticHost.process?.env) {
      diagnosticHost.process.env.HBS_RUNTIME_CAPABILITY_ACTION_KIND_DIAGNOSTICS = '1'
    }
    classifyRuntimeToolActionKind({
      kind: 'mcp.tool',
      name: 'server.dynamic_0',
    })
    classifyRuntimeToolActionKind({
      kind: 'mcp.tool',
      name: 'server.dynamic_0',
    })
    expect(warn).toHaveBeenCalledTimes(1)
  })
})

describe('tool execution plan', () => {
  function hosted(support: ProviderHostedToolSupport): ProviderHostedToolCandidate {
    return {
      profile: {
        profileId: 'xai-responses:web_search',
        protocol: 'openai-responses',
        provider: 'xai',
        capability: 'web.search',
        wireName: 'web_search',
        replacesLogicalTools: ['web_search'],
      },
      evidence: { support, source: 'fixture' },
    }
  }

  it.each([
    ['openai-compatible-chat-completions', 'deepseek-flash', 'deepseek_web_search'],
    ['openai-responses', 'deepseek-flash', 'deepseek_web_search'],
    ['openai-responses', 'deepseek-v4-pro', 'web_search'],
  ] as const)('requires explicit provider search for DeepSeek %s %s', (protocol, model, wireName) => {
    const identity = { provider: 'deepseek', endpoint: 'https://api.deepseek.com', model }
    const hostedCandidate = resolveProviderHostedToolCandidate({ ...identity, protocol, capability: 'web.search' })
    const input = { identity, hostedCandidate, autoHostedSelection: HOSTED_SEARCH_AUTO_SELECTION }
    for (const hostSearchExecutable of [true, false]) {
      const auto = plan({ ...input, hostSearchExecutable })
      expect(auto.search).toMatchObject({ route: hostSearchExecutable ? 'host' : 'none', reason: 'hosted_auto_deferred' })
      expect(auto.hostedSelections).toEqual([])
      expect(isToolExcludedByExecutionPlan(auto, 'web_search')).toBe(!hostSearchExecutable)
      expect(plan({ ...input, hostSearchExecutable, preference: 'provider' }).hostedSelections).toMatchObject([{ wireName }])
    }
    expect(plan({ ...input, preference: 'provider', hostedSearchAuthorized: false }).search.route).toBe('none')
    expect(plan({ ...input, preference: 'off', hostSearchExecutable: true }).search.route).toBe('none')
  })

  function plan(overrides: Partial<ToolExecutionPlanInput>) {
    return compileToolExecutionPlan({
      preference: 'auto',
      searchPermitted: true,
      hostSearchExecutable: false,
      identity: { provider: 'xai', model: 'grok-4.6', endpoint: 'https://api.x.ai/v1' },
      ...overrides,
    })
  }

  it.each<[string, Partial<ToolExecutionPlanInput>, string, string]>([
    ['hosted supported, host present', { hostSearchExecutable: true, hostedCandidate: hosted('supported') }, 'hosted', 'hosted_supported'],
    ['hosted supported, no host', { hostedCandidate: hosted('supported') }, 'hosted', 'hosted_supported'],
    ['hosted unsupported, host present', { hostSearchExecutable: true, hostedCandidate: hosted('unsupported') }, 'host', 'host_after_hosted_unsupported'],
    ['hosted unsupported, no host', { hostedCandidate: hosted('unsupported') }, 'none', 'no_search_implementation'],
    ['hosted unknown, host present', { hostSearchExecutable: true, hostedCandidate: hosted('unknown') }, 'host', 'host_preferred_over_unknown_hosted'],
    ['hosted unknown, no host', { hostedCandidate: hosted('unknown') }, 'hosted', 'hosted_unknown_attempt'],
    ['no adapter, host present', { hostSearchExecutable: true }, 'host', 'host_only_implementation'],
    ['no adapter, no host', {}, 'none', 'no_search_implementation'],
  ])('auto: %s', (_name, overrides, route, reason) => {
    const compiled = plan(overrides)
    expect(compiled.search).toMatchObject({ permitted: true, route, reason })
    expect(compiled.hostedSelections.length).toBe(route === 'hosted' ? 1 : 0)
    expect(isToolExcludedByExecutionPlan(compiled, 'web_search')).toBe(route !== 'host')
  })

  it('marks an unknown-compatibility attempt so the surface can say it is unverified', () => {
    expect(plan({ hostedCandidate: hosted('unknown') }).hostedSelections[0]).toMatchObject({
      profileId: 'xai-responses:web_search',
      wireName: 'web_search',
      compatibility: 'unknown',
      options: {},
    })
    expect(plan({ hostedCandidate: hosted('supported') }).hostedSelections[0]?.compatibility).toBe('supported')
  })

  it.each<[WebSearchExecutionPreference, Partial<ToolExecutionPlanInput>, string, string]>([
    ['provider', { hostedCandidate: hosted('supported'), hostSearchExecutable: true }, 'hosted', 'hosted_explicit'],
    ['provider', { hostedCandidate: hosted('unknown') }, 'hosted', 'hosted_explicit'],
    ['provider', { hostedCandidate: hosted('unsupported'), hostSearchExecutable: true }, 'none', 'hosted_explicit_unsupported'],
    ['provider', { hostSearchExecutable: true }, 'none', 'hosted_explicit_unavailable'],
    ['host', { hostedCandidate: hosted('supported'), hostSearchExecutable: true }, 'host', 'host_explicit'],
    ['host', { hostedCandidate: hosted('supported') }, 'none', 'host_explicit_unconfigured'],
  ])('%s: honours the explicit choice and never switches silently', (preference, overrides, route, reason) => {
    const compiled = plan({ preference, ...overrides })
    expect(compiled.search).toMatchObject({ route, reason })
    expect(compiled.hostedSelections.length).toBe(route === 'hosted' ? 1 : 0)
  })

  it('declares nothing when search is off or not permitted this turn', () => {
    const off = plan({ preference: 'off', hostedCandidate: hosted('supported'), hostSearchExecutable: true })
    expect(off.search).toMatchObject({ permitted: false, route: 'none', reason: 'search_disabled' })
    expect(off.exclusions).toEqual([{ toolName: 'web_search', reason: 'search_disabled' }])
    const denied = plan({ searchPermitted: false, hostedCandidate: hosted('supported'), hostSearchExecutable: true })
    expect(denied.search).toMatchObject({ permitted: false, route: 'none', reason: 'search_not_permitted' })
    expect(denied.exclusions).toEqual([])
    expect(denied.hostedSelections).toEqual([])
  })

  it('binds the identity to provider, model, endpoint host and preference without secrets', () => {
    expect(plan({}).identity).toBe('xai|grok-4.6|api.x.ai|auto')
    expect(plan({ identity: { provider: 'OpenAI', model: 'gpt-5.5', endpoint: 'not a url' } }).identity).toBe('openai|gpt-5.5||auto')
    expect(plan({ hostedCandidate: hosted('supported') }).search.hostedSupport).toBe('supported')
  })

  it('normalizes only the four known preferences', () => {
    expect(normalizeWebSearchExecutionPreference('provider')).toBe('provider')
    expect(normalizeWebSearchExecutionPreference('brave')).toBeUndefined()
    expect(normalizeWebSearchExecutionPreference(undefined)).toBeUndefined()
  })

  it('falls back to host for a persisted value it cannot recognize', () => {
    expect(resolveWebSearchExecutionPreference('provider')).toBe('provider')
    expect(resolveWebSearchExecutionPreference('brave')).toBe('host')
    expect(resolveWebSearchExecutionPreference(undefined)).toBe('host')
    expect(WEB_SEARCH_EXECUTION_COMPATIBILITY_FALLBACK).toBe('host')
  })

  it('keeps auto on the pre-hosted path while the rollout gate is deferred', () => {
    const withHost = plan({ hostedCandidate: hosted('supported'), hostSearchExecutable: true, autoHostedSelection: 'deferred' })
    expect(withHost.search).toMatchObject({ route: 'host', reason: 'hosted_auto_deferred' })
    expect(isToolExcludedByExecutionPlan(withHost, 'web_search')).toBe(false)
    const withoutHost = plan({ hostedCandidate: hosted('supported'), autoHostedSelection: 'deferred' })
    expect(withoutHost.search).toMatchObject({ route: 'none', reason: 'hosted_auto_deferred' })
    expect(withoutHost.hostedSelections).toEqual([])
    expect(plan({ hostedCandidate: hosted('supported'), autoHostedSelection: 'enabled' }).search.route).toBe('hosted')
    expect(plan({ preference: 'provider', hostedCandidate: hosted('supported'), autoHostedSelection: 'deferred' }).search.route).toBe('hosted')
    expect(plan({ hostSearchExecutable: true, autoHostedSelection: 'deferred' }).search.reason).toBe('host_only_implementation')
    expect(plan({ hostedCandidate: hosted('supported'), autoHostedSelection: HOSTED_SEARCH_AUTO_SELECTION }).search.route).toBe('hosted')
  })
})

describe('runtime command surface', () => {
  function capability(input: Pick<RuntimeCapabilityEntry, 'id' | 'name'> & Partial<RuntimeCapabilityEntry>): RuntimeCapabilityEntry {
    return {
      kind: 'builtin.tool',
      sourceRef: { kind: 'builtin', id: input.id, name: input.name },
      enabled: true,
      mounted: true,
      risk: 'low',
      trust: 'builtin',
      workspaceScoped: true,
      labels: [],
      audit: {
        inspectable: true,
        executable: true,
        state: 'ready',
        reason: 'ready',
        warnings: [],
      },
      ...input,
    }
  }

  it('projects mounted commands and unavailable capabilities from registry state', () => {
    const surface = buildRuntimeCommandSurface({
      now: '2026-08-01T00:00:00.000Z',
      capabilities: [
        capability({ id: 'read', name: 'file_read', actionKind: 'read' }),
        capability({ id: 'command', name: 'run_command', actionKind: 'command', risk: 'high' }),
        capability({
          id: 'disabled',
          name: 'disabled_tool',
          enabled: false,
          audit: {
            inspectable: true,
            executable: false,
            state: 'disabled',
            reason: 'disabled',
            warnings: [],
          },
        }),
      ],
    })

    expect(surface.generatedAt).toBe('2026-08-01T00:00:00.000Z')
    expect(surface.items.map((item) => [item.capabilityId, item.commandState])).toEqual([
      ['disabled', 'unavailable'],
      ['command', 'mounted'],
      ['read', 'mounted'],
    ])
    expect(surface.states).toMatchObject({ unavailable: 1, mounted: 2 })
    expect(surface.executable).toBe(2)
  })

  it('sorts equal-state capabilities deterministically and applies the limit', () => {
    const surface = buildRuntimeCommandSurface({
      capabilities: [
        capability({ id: 'b', name: 'beta', actionKind: 'read' }),
        capability({ id: 'a', name: 'alpha', actionKind: 'read' }),
      ],
      limit: 1,
    })

    expect(surface.total).toBe(2)
    expect(surface.items.map((item) => item.capabilityName)).toEqual(['alpha'])
  })

  it('rejects malformed capability metadata', () => {
    expect(sanitizeRuntimeCommandSurfaceCapabilityEntry({ name: 'missing-id' })).toBeNull()
    expect(sanitizeRuntimeCommandSurfaceCapabilityEntry(null)).toBeNull()
  })
})

describe('tool surface base-mode activation', () => {
  it('keeps ordinary turns in the coding base mode', () => {
    expect(createToolSurfaceEntryContext({ planMode: false })).toBeUndefined()
    expect(resolveToolSurfaceScenarioActivation({ entryContext: {} })).toEqual({
      requestedScenario: 'coding',
      effectiveScenario: 'coding',
      reasonCodes: ['CODING_DEFAULT'],
    })
  })

  it('uses plan mode without accepting the removed image-task switch', () => {
    const entryContext = normalizeToolSurfaceEntryContext({
      imageTask: true,
      planMode: true,
    })

    expect(entryContext).toEqual({ planMode: true })
    expect(resolveToolSurfaceScenarioActivation({ entryContext })).toEqual({
      requestedScenario: 'plan-mode',
      effectiveScenario: 'plan-mode',
      reasonCodes: ['PLAN_MODE_REQUESTED'],
    })
  })

  it('does not let untrusted entry metadata activate an authority-bearing scenario', () => {
    const entryContext = normalizeToolSurfaceEntryContext({
      scenario: 'implementation',
      implementation: true,
    })

    expect(entryContext).toEqual({})
    expect(resolveToolSurfaceScenarioActivation({ entryContext })).toEqual({
      requestedScenario: 'coding',
      effectiveScenario: 'coding',
      reasonCodes: ['CODING_DEFAULT'],
    })
  })
})
