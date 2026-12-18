// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'

import {
  getCanonicalToolRegistryEntry,
  getCanonicalToolRegistryEntryByWireName,
  RUNTIME_DEFAULT_TOOL_NAMES,
  RUNTIME_NATIVE_DISPATCHABLE_TOOL_NAMES,
  RUNTIME_NATIVE_PARALLEL_READ_ONLY_TOOL_NAMES,
} from '../tools/canonicalToolRegistry'
import {
  createNativeBuiltinRuntimeToolName,
  createNativeMcpRuntimeToolName,
  createNativeMcpRuntimeToolNames,
  isNativeRuntimeToolName,
  NATIVE_RUNTIME_TOOL_NAME_MAX_LENGTH,
} from './nativeRuntimeToolNameContract'
import {
  createShellCommandHostTransportGuidance,
  createShellCommandJsonSchema,
  createShellCommandModelDescription,
  normalizeShellCommandInput,
  SHELL_COMMAND_DEFAULT_TIMEOUT_MS,
} from './shellCommandContract'
import {
  createTaskOutputJsonSchema,
  normalizeTaskOutputInput,
  TASK_OUTPUT_DEFAULT_BLOCK,
  TASK_OUTPUT_DEFAULT_TIMEOUT_MS,
  TASK_OUTPUT_MAX_TIMEOUT_MS,
} from './taskOutputContract'
import {
  createExecCommandJsonSchema,
  createWriteStdinJsonSchema,
  normalizeExecCommandInput,
  normalizeWriteStdinInput,
} from './unifiedExecToolContract'

describe('HBS Unified ShellCommand model contract', () => {
  it('normalizes stable shell and login selection fields', () => {
    expect(normalizeShellCommandInput({
      command: 'echo ok',
      shell: 'bash',
      login: true,
    })).toEqual({
      status: 'normalized',
      input: { command: 'echo ok', shell: 'bash', login: true },
    })
    expect(normalizeShellCommandInput({ command: 'echo ok', login: 'yes' })).toMatchObject({
      status: 'rejected',
      reasonCode: 'run_command_login_invalid',
    })
    expect(normalizeShellCommandInput({
      command: 'echo custom',
      shell: 'C:\\portable\\bash.exe',
    })).toMatchObject({
      status: 'normalized',
      input: { shell: 'C:\\portable\\bash.exe' },
    })
  })

  it('advertises the unified permission-request fields on the Provider wire', () => {
    const schema = createShellCommandJsonSchema() as {
      properties: Record<string, {
        description?: string
        enum?: string[]
        maxLength?: number
        type?: string
      }>
      required: string[]
      additionalProperties: boolean
    }

    expect(schema.properties.command.description).toContain('PowerShell script body')
    expect(schema.properties.command.description).toContain('do not prefix the value with powershell')
    expect(schema.properties.workdir.description).toContain('active Location')
    expect(schema.properties.timeout.description).toContain(String(SHELL_COMMAND_DEFAULT_TIMEOUT_MS))
    expect(schema.properties.timeout).not.toHaveProperty('maximum')
    expect(schema.properties.description).toMatchObject({ type: 'string' })
    expect(schema.properties.description).not.toHaveProperty('maxLength')
    expect(schema.properties.run_in_background).toMatchObject({ type: 'boolean' })
    expect(schema.properties.run_in_background.description).toContain('never expands sandbox authority')
    expect(schema.properties.sandbox_permissions).toMatchObject({
      type: 'string',
      enum: ['use_default', 'require_escalated'],
    })
    expect(schema.properties.sandbox_permissions.description).toContain('does not grant authority')
    expect(schema.properties).not.toHaveProperty('additional_permissions')
    expect(schema.properties.justification).toMatchObject({ type: 'string' })
    expect(schema.properties.justification).not.toHaveProperty('maxLength')
    expect(schema.properties.justification.description).toContain('Optional')
    expect(Object.keys(schema.properties)).toEqual([
      'command',
      'workdir',
      'timeout',
      'description',
      'run_in_background',
      'shell',
      'login',
      'sandbox_permissions',
      'justification',
      'prefix_rule',
    ])
    expect(schema.required).toEqual(['command'])
    expect(schema.additionalProperties).toBe(false)
  })

  it('describes the exact Host-selected PowerShell edition without changing authority', () => {
    const pwshGuidance = createShellCommandHostTransportGuidance({ executable: 'pwsh' })
    expect(pwshGuidance).toContain('Host selected PowerShell 7+ (pwsh.exe)')
    expect(pwshGuidance).toContain('pipeline chain operators && and || are available')
    expect(pwshGuidance).not.toContain('unless the request identifies pwsh.exe')

    const desktopGuidance = createShellCommandHostTransportGuidance({
      executable: 'powershell',
    })
    expect(desktopGuidance).toContain('Host selected Windows PowerShell 5.1 (powershell.exe)')
    expect(desktopGuidance).toContain('does not support && or ||')
    expect(desktopGuidance).toContain('A; if ($?) { B }')

    expect(createShellCommandModelDescription({ executable: 'pwsh' }))
      .toContain('authority come from the Host-selected SandboxPolicy')
  })
})

describe('HBS Unified ShellCommand input normalization', () => {
  it('ignores invalid prefix_rule amendments and accepts long stable prefixes', () => {
    expect(normalizeShellCommandInput({
      command: 'Get-ChildItem',
      prefix_rule: 'invalid',
    })).toMatchObject({ status: 'normalized', input: { command: 'Get-ChildItem' } })
    const longPrefix = Array.from({ length: 100 }, (_, index) => `token-${index}`)
    expect(normalizeShellCommandInput({
      command: 'Get-ChildItem',
      prefix_rule: longPrefix,
    })).toMatchObject({ status: 'normalized', input: { prefix_rule: longPrefix } })
  })

  it.each([
    ['null', null, 'run_command_input_invalid'],
    ['array', [], 'run_command_input_invalid'],
    ['missing command', {}, 'run_command_command_invalid'],
    ['non-string command', { command: 42 }, 'run_command_command_invalid'],
    ['non-string workdir', { command: 'echo ok', workdir: null }, 'run_command_workdir_invalid'],
    ['string timeout', { command: 'echo ok', timeout: '1000' }, 'run_command_timeout_invalid'],
    ['fractional timeout', { command: 'echo ok', timeout: 1.5 }, 'run_command_timeout_invalid'],
    ['zero timeout', { command: 'echo ok', timeout: 0 }, 'run_command_timeout_invalid'],
    ['infinite timeout', { command: 'echo ok', timeout: Number.POSITIVE_INFINITY }, 'run_command_timeout_invalid'],
    ['non-string description', { command: 'echo ok', description: 42 }, 'run_command_description_invalid'],
    [
      'non-boolean run_in_background',
      { command: 'echo ok', run_in_background: 'true' },
      'run_command_run_in_background_invalid',
    ],
    [
      'non-string sandbox_permissions',
      { command: 'echo ok', sandbox_permissions: true },
      'run_command_sandbox_permission_request_invalid',
    ],
    [
      'unknown sandbox_permissions value',
      { command: 'echo ok', sandbox_permissions: 'danger-full-access' },
      'run_command_sandbox_permission_request_invalid',
    ],
    [
      'non-string justification',
      { command: 'echo ok', sandbox_permissions: 'require_escalated', justification: 42 },
      'run_command_justification_invalid',
    ],
    [
      'justification without sandbox_permissions',
      { command: 'echo ok', justification: 'not bound to an escalation request' },
      'run_command_justification_without_escalation_rejected',
    ],
    [
      'additional permissions without request mode',
      {
        command: 'echo ok',
        additional_permissions: { file_system: { read: ['C:\\external'] } },
      },
      'run_command_additional_permissions_retired',
    ],
    [
      'missing additional permissions payload',
      {
        command: 'echo ok',
        sandbox_permissions: 'with_additional_permissions',
        justification: 'Read the external fixture.',
      },
      'run_command_sandbox_permission_request_invalid',
    ],
    [
      'extra nested additional permission field',
      {
        command: 'echo ok',
        sandbox_permissions: 'with_additional_permissions',
        additional_permissions: {
          file_system: { read: ['C:\\external'], recursive: true },
        },
        justification: 'Read the external fixture.',
      },
      'run_command_sandbox_permission_request_invalid',
    ],
    [
      'additional permissions combined with escalation',
      {
        command: 'echo ok',
        sandbox_permissions: 'require_escalated',
        additional_permissions: { file_system: { read: ['C:\\external'] } },
        justification: 'Use the external fixture.',
      },
      'run_command_additional_permissions_retired',
    ],
    [
      'Host shell environment policy injection',
      { command: 'echo ok', shellEnvironmentPolicy: { inherit: 'none' } },
      'run_command_host_environment_authority_rejected',
    ],
    [
      'environment value injection',
      { command: 'echo ok', env: { PATH: 'C:\\attacker' } },
      'run_command_host_environment_authority_rejected',
    ],
    [
      'sandbox bypass injection',
      { command: 'echo ok', dangerouslyDisableSandbox: true },
      'run_command_host_sandbox_authority_rejected',
    ],
    [
      'sandbox policy injection',
      { command: 'echo ok', sandboxPolicy: { mode: 'danger-full-access' } },
      'run_command_host_sandbox_authority_rejected',
    ],
    [
      'legacy command execution-control injection',
      { command: 'echo ok', commandApprovalAuthority: { decision: 'allow' } },
      'run_command_host_execution_control_rejected',
    ],
  ] as const)('rejects %s', (_name, input, reasonCode) => {
    expect(normalizeShellCommandInput(input)).toMatchObject({
      status: 'rejected',
      reasonCode,
    })
  })

  it('keeps legacy three-field callers compatible and preserves execution strings exactly', () => {
    expect(normalizeShellCommandInput({
      command: '  echo\n\0ok  ',
      workdir: '',
      timeout: 1,
    })).toEqual({
      status: 'normalized',
      input: {
        command: '  echo\n\0ok  ',
        workdir: '',
        timeout: 1,
      },
    })
  })

  it('normalizes description to one line without adding a Sandbox-specific length ceiling', () => {
    expect(normalizeShellCommandInput({
      command: 'npm test',
      description: '  Run\n\tproject   tests  ',
      run_in_background: false,
    })).toEqual({
      status: 'normalized',
      input: {
        command: 'npm test',
        description: 'Run project tests',
        run_in_background: false,
      },
    })

    const unicodeBoundary = '🚀'.repeat(10_000)
    expect(normalizeShellCommandInput({
      command: 'echo ok',
      description: unicodeBoundary,
      run_in_background: true,
    })).toEqual({
      status: 'normalized',
      input: {
        command: 'echo ok',
        description: unicodeBoundary,
        run_in_background: true,
      },
    })
  })

  it('keeps explicit sandbox choices while allowing stable long and background requests', () => {
    expect(normalizeShellCommandInput({
      command: 'npm test',
      sandbox_permissions: 'use_default',
      justification: 'optional context',
      run_in_background: true,
    })).toEqual({
      status: 'normalized',
      input: {
        command: 'npm test',
        sandbox_permissions: 'use_default',
        justification: 'optional context',
        run_in_background: true,
      },
    })

    expect(normalizeShellCommandInput({
      command: 'Write-Output elevated',
      sandbox_permissions: 'require_escalated',
      justification: '  Install\n\tthe required   signed dependency.  ',
      run_in_background: false,
    })).toEqual({
      status: 'normalized',
      input: {
        command: 'Write-Output elevated',
        sandbox_permissions: 'require_escalated',
        justification: 'Install the required signed dependency.',
        run_in_background: false,
      },
    })

    const boundaryCommand = 'x'.repeat(10_000)
    const boundaryJustification = '🚀'.repeat(2_000)
    expect(normalizeShellCommandInput({
      command: boundaryCommand,
      sandbox_permissions: 'require_escalated',
      justification: boundaryJustification,
      run_in_background: true,
    })).toEqual({
      status: 'normalized',
      input: {
        command: boundaryCommand,
        sandbox_permissions: 'require_escalated',
        justification: boundaryJustification,
        run_in_background: true,
      },
    })

    expect(normalizeShellCommandInput({
      command: 'Write-Output elevated',
      sandbox_permissions: 'require_escalated',
    })).toEqual({
      status: 'normalized',
      input: {
        command: 'Write-Output elevated',
        sandbox_permissions: 'require_escalated',
      },
    })
  })

  it('rejects accessor, prototype, and augmented-array payload anomalies', () => {
    const accessorInput = { command: 'echo ok' } as Record<string, unknown>
    Object.defineProperty(accessorInput, 'additional_permissions', {
      enumerable: true,
      get: () => ({ file_system: { read: ['C:\\external'] } }),
    })
    expect(normalizeShellCommandInput(accessorInput)).toMatchObject({
      status: 'rejected',
      reasonCode: 'run_command_input_invalid',
    })

    const inherited = Object.create({ authority: true }) as Record<string, unknown>
    inherited.command = 'echo ok'
    expect(normalizeShellCommandInput(inherited)).toMatchObject({
      status: 'rejected',
      reasonCode: 'run_command_input_invalid',
    })

    const augmentedPaths = ['C:\\external'] as string[] & { authority?: boolean }
    augmentedPaths.authority = true
    expect(normalizeShellCommandInput({
      command: 'echo ok',
      sandbox_permissions: 'with_additional_permissions',
      additional_permissions: { file_system: { read: augmentedPaths } },
      justification: 'Read the external fixture.',
    })).toMatchObject({
      status: 'rejected',
      reasonCode: 'run_command_sandbox_permission_request_invalid',
    })
  })

  it('strips ordinary unknown fields while rejecting known Host authority injection separately', () => {
    expect(normalizeShellCommandInput({
      command: 'echo ok',
      cwd: '/legacy',
      runInBackground: true,
      backgroundAfterMs: 1,
      extra: { nested: true },
    })).toEqual({
      status: 'normalized',
      input: { command: 'echo ok' },
    })
  })

  it('accepts positive integer timeouts above the Host runtime soft ceiling', () => {
    expect(normalizeShellCommandInput({
      command: '',
      timeout: 600_001,
    })).toEqual({
      status: 'normalized',
      input: { command: '', timeout: 600_001 },
    })
  })
})

describe('stable unified exec root tool adapters', () => {
  it('routes read-only product addresses away from shell execution', () => {
    expect(normalizeExecCommandInput({ cmd: 'Get-Content hongbaoshu://session/previous' })).toMatchObject({ status: 'rejected', reasonCode: 'exec_command_app_resource_read_only' })
    expect(normalizeExecCommandInput({ cmd: 'Get-ChildItem', workdir: 'hongbaoshu://help/' })).toMatchObject({ status: 'rejected', reasonCode: 'exec_command_app_resource_read_only' })
  })

  it.each(['yield_time_ms', 'yield-time_ms'])('normalizes the public %s spelling for commands and continuations', key => {
    expect(normalizeExecCommandInput({ cmd: 'Write-Output ok', [key]: 15000 })).toMatchObject({
      status: 'normalized',
      input: { unified_exec: { yieldTimeMs: 15000 } },
    })
    expect(normalizeWriteStdinInput({ session_id: 7, [key]: 15000 })).toMatchObject({
      status: 'normalized',
      input: { session_id: 7, 'yield-time_ms': 15000 },
    })
  })

  it('pairs the catalog instructions with unified execution fields and authority', () => {
    const command = getCanonicalToolRegistryEntryByWireName('exec_command')!
    expect(command.description).toContain('in cmd')
    expect(command.description).toContain('session_id')
    expect(command.description).toContain('do not grant authority')
    expect(command.description).toContain('resolved workdir is accessible')
    expect(command.description).not.toContain('run_in_background')
    expect(command.description).not.toContain('description is')
    expect(normalizeExecCommandInput({ cmd: 'Get-Date', workdir: '.', 'yield-time_ms': 10000 })).toMatchObject({ status: 'normalized' })
    expect(getCanonicalToolRegistryEntryByWireName('control_command')?.description).toContain('session_id returned by exec_command')
  })

  it('projects run_command and task_output through stable root wire names with aliases', () => {
    expect(getCanonicalToolRegistryEntry('run_command')?.wireName).toBe('exec_command')
    expect(getCanonicalToolRegistryEntryByWireName('exec_command')?.logicalName).toBe('run_command')
    expect(getCanonicalToolRegistryEntryByWireName('shell_command')?.logicalName).toBe('run_command')
    expect(getCanonicalToolRegistryEntry('task_output')?.wireName).toBe('control_command')
    expect(getCanonicalToolRegistryEntryByWireName('control_command')?.logicalName).toBe('task_output')
    expect(getCanonicalToolRegistryEntryByWireName('task_output')?.logicalName).toBe('task_output')
  })

  it('binds exec transport fields into one normalized command input', () => {
    const normalized = normalizeExecCommandInput({
      cmd: 'Get-Location',
      workdir: 'C:\\workspace',
      tty: true,
      'yield-time_ms': 1,
      max_output_tokens: 2_000,
      sandbox_permissions: 'use_default',
      environment_id: 'local',
    })
    if (normalized.status === 'rejected') throw new Error(`${normalized.reasonCode}: ${normalized.message}`)
    expect(normalized).toMatchObject({
      status: 'normalized',
      input: {
        command: 'Get-Location',
        timeout: 250,
        sandbox_permissions: 'use_default',
        unified_exec: {
          tty: true,
          yieldTimeMs: 250,
          maxOutputTokens: 2_000,
          environmentId: 'local',
        },
      },
    })
    expect(createExecCommandJsonSchema()).toMatchObject({ required: ['cmd'], additionalProperties: false })
    expect((createExecCommandJsonSchema().properties as Record<string, unknown>)).not.toHaveProperty('yield-time_ms')
    expect((createExecCommandJsonSchema().properties as Record<string, unknown>)).not.toHaveProperty('environment_id')
    expect((createWriteStdinJsonSchema().properties as Record<string, unknown>)).not.toHaveProperty('yield-time_ms')
  })

  it('accepts large positive output budgets for downstream policy capping', () => {
    const resolution = normalizeExecCommandInput({
      cmd: 'Write-Output ok',
      max_output_tokens: 250_000,
    })
    expect(resolution.status).toBe('normalized')
    if (resolution.status !== 'normalized') return
    expect(resolution.input.unified_exec?.maxOutputTokens).toBe(250_000)
    const schema = createExecCommandJsonSchema()
    expect(schema).toMatchObject({
      properties: { max_output_tokens: { type: 'integer' } },
    })
    expect((schema.properties as Record<string, Record<string, unknown>>)
      .max_output_tokens).not.toHaveProperty('maximum')
    expect((schema.properties as Record<string, Record<string, unknown>>)
      .max_output_tokens).not.toHaveProperty('minimum')
  })

  it('accepts long multi-minute yield times while clamping at the Host timer ceiling', () => {
    expect(normalizeExecCommandInput({
      cmd: 'Write-Output ok',
      'yield-time_ms': 120_000,
      max_output_tokens: 0,
    })).toMatchObject({
      status: 'normalized',
      input: { timeout: 120_000, unified_exec: { yieldTimeMs: 120_000, maxOutputTokens: 0 } },
    })
    expect(normalizeExecCommandInput({
      cmd: 'Write-Output ok',
      'yield-time_ms': 3_000_000_000,
      max_output_tokens: 0,
    })).toMatchObject({
      status: 'normalized',
      input: { timeout: 2_147_483_647, unified_exec: { yieldTimeMs: 2_147_483_647, maxOutputTokens: 0 } },
    })
    expect(normalizeWriteStdinInput({
      session_id: 7,
      chars: 'x',
      'yield-time_ms': 600_000,
      max_output_tokens: 0,
    })).toMatchObject({
      status: 'normalized',
      input: { 'yield-time_ms': 600_000, max_output_tokens: 0 },
    })
    expect(normalizeWriteStdinInput({
      session_id: 7,
      'yield-time_ms': 3_000_000_000,
    })).toMatchObject({
      status: 'normalized',
      input: { 'yield-time_ms': 2_147_483_647 },
    })
  })

  it('normalizes write and empty-poll defaults without command authority fields', () => {
    expect(normalizeWriteStdinInput({ session_id: 7, chars: 'x' })).toMatchObject({
      status: 'normalized',
      input: { session_id: 7, chars: 'x', 'yield-time_ms': 250 },
    })
    expect(normalizeWriteStdinInput({ session_id: 7 })).toMatchObject({
      status: 'normalized',
      input: { session_id: 7, chars: '', 'yield-time_ms': 5_000 },
    })
    expect(createWriteStdinJsonSchema()).toMatchObject({ required: ['session_id'], additionalProperties: false })
  })
})

describe('task_output model contract', () => {
  it('advertises the strict Claude-compatible input shape and defaults', () => {
    expect(createTaskOutputJsonSchema()).toEqual({
      type: 'object',
      properties: {
        task_id: {
          type: 'string',
          minLength: 1,
          description: 'Opaque task ID returned by a backgrounded run_command call.',
        },
        block: {
          type: 'boolean',
          default: true,
          description: 'Wait for the task to reach a terminal state. Defaults to true.',
        },
        timeout: {
          type: 'integer',
          minimum: 0,
          maximum: TASK_OUTPUT_MAX_TIMEOUT_MS,
          default: 30_000,
          description: 'Maximum wait in milliseconds when block is true. Defaults to 30000.',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description: 'Optional UTF-8 byte offset to read from retained output.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          description: 'Optional maximum UTF-8 bytes to return for this output page.',
        },
      },
      required: ['task_id'],
      additionalProperties: false,
    })
  })

  it('registers one model-visible, Host-managed, read-only background query', () => {
    const entry = getCanonicalToolRegistryEntry('task_output')

    expect(entry).toMatchObject({
      capabilityId: 'runtime.command.task_output',
      logicalName: 'task_output',
      wireName: 'control_command',
      exposure: 'model-visible',
      kind: 'background-task',
      actionKind: 'read',
      risk: 'low',
      concurrencySafe: true,
      claudeHostManaged: true,
      defaultMounted: false,
      nativeDispatchable: true,
    })
    expect(entry?.schema?.toolName).toBe('task_output')
    expect(getCanonicalToolRegistryEntryByWireName('task_output')).toBe(entry)
    expect(RUNTIME_DEFAULT_TOOL_NAMES).not.toContain('task_output')
    expect(RUNTIME_NATIVE_DISPATCHABLE_TOOL_NAMES).toContain('task_output')
    expect(RUNTIME_NATIVE_PARALLEL_READ_ONLY_TOOL_NAMES).toContain('task_output')
  })

  it.each(['command_status', 'inspect_background_command', 'extend_background_command'])(
    'keeps legacy alias %s dispatch-only',
    (toolName) => {
      expect(getCanonicalToolRegistryEntry(toolName)).toMatchObject({ exposure: 'dispatch-only' })
    },
  )
})

describe('task_output input normalization', () => {
  it('applies the blocking defaults without changing the opaque task ID', () => {
    expect(normalizeTaskOutputInput({ task_id: '  task\nopaque  ' })).toEqual({
      status: 'normalized',
      input: {
        task_id: '  task\nopaque  ',
        block: TASK_OUTPUT_DEFAULT_BLOCK,
        timeout: TASK_OUTPUT_DEFAULT_TIMEOUT_MS,
      },
    })
  })

  it('accepts non-blocking polling and both timeout boundaries', () => {
    expect(normalizeTaskOutputInput({ task_id: 'task-zero', block: false, timeout: 0 })).toEqual({
      status: 'normalized',
      input: { task_id: 'task-zero', block: false, timeout: 0 },
    })
    expect(normalizeTaskOutputInput({
      task_id: 'task-max',
      timeout: TASK_OUTPUT_MAX_TIMEOUT_MS,
    })).toEqual({
      status: 'normalized',
      input: {
        task_id: 'task-max',
        block: true,
        timeout: TASK_OUTPUT_MAX_TIMEOUT_MS,
      },
    })
  })

  it.each([
    ['null input', null, 'task_output_input_invalid'],
    ['array input', [], 'task_output_input_invalid'],
    ['missing task ID', {}, 'task_output_task_id_invalid'],
    ['empty task ID', { task_id: '   ' }, 'task_output_task_id_invalid'],
    ['non-string task ID', { task_id: 7 }, 'task_output_task_id_invalid'],
    ['non-boolean block', { task_id: 'task', block: 1 }, 'task_output_block_invalid'],
    ['fractional timeout', { task_id: 'task', timeout: 1.5 }, 'task_output_timeout_invalid'],
    ['negative timeout', { task_id: 'task', timeout: -1 }, 'task_output_timeout_invalid'],
    ['excess timeout', { task_id: 'task', timeout: TASK_OUTPUT_MAX_TIMEOUT_MS + 1 }, 'task_output_timeout_invalid'],
    ['infinite timeout', { task_id: 'task', timeout: Number.POSITIVE_INFINITY }, 'task_output_timeout_invalid'],
    ['extra field', { task_id: 'task', wait_ms: 1 }, 'task_output_additional_properties_rejected'],
  ] as const)('rejects %s', (_label, input, reasonCode) => {
    expect(normalizeTaskOutputInput(input)).toMatchObject({
      status: 'rejected',
      reasonCode,
    })
  })
})

describe('native runtime Provider tool names', () => {
  it('keeps sanitized MCP names portable, bounded, unique, and deterministic', () => {
    const inputs = [{
      serverId: 'server.with punctuation',
      toolName: `read-${'x'.repeat(96)}-first`,
      capabilityId: 'mcp:first',
    }, {
      serverId: 'server/with punctuation',
      toolName: `read-${'x'.repeat(96)}-second`,
      capabilityId: 'mcp:second',
    }]
    const project = () => {
      const seen = new Set<string>()
      return inputs.map((input) => createNativeMcpRuntimeToolName(input, seen))
    }

    const names = project()
    expect(names).toEqual(project())
    expect(new Set(names).size).toBe(names.length)
    expect(names.every((name) => name.length <= NATIVE_RUNTIME_TOOL_NAME_MAX_LENGTH)).toBe(true)
    expect(names.every(isNativeRuntimeToolName)).toBe(true)
  })

  it('uses fixed SHA-1 suffixes for the first overlong MCP name', () => {
    const input = {
      serverId: 'server',
      toolName: `read_${'x'.repeat(96)}`,
      capabilityId: 'mcp:server:long',
    }

    expect(createNativeMcpRuntimeToolName(input)).toBe(
      'mcp__server__read_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx_2a0642e385c8',
    )
  })

  it('hashes every sanitized collision and returns stable raw-identity order', () => {
    const second = {
      serverId: 'server/one',
      toolName: 'read.value',
      capabilityId: 'mcp:second',
    }
    const first = {
      serverId: 'server-one',
      toolName: 'read/value',
      capabilityId: 'mcp:first',
    }

    const projected = createNativeMcpRuntimeToolNames([second, first])

    expect(projected.map(({ input }) => input)).toEqual([first, second])
    expect(projected.map(({ name }) => name)).toEqual([
      'mcp__server_one_e5c0c3b66d6d__read_value',
      'mcp__server_one_bdaa6c86de6d__read_value',
    ])
    expect(projected.every(({ name }) => isNativeRuntimeToolName(name))).toBe(true)
  })

  it('skips exact duplicate raw MCP identities without losing the retained binding', () => {
    const retained = {
      serverId: 'server',
      toolName: 'read',
      capabilityId: 'mcp:retained',
    }
    const duplicate = { ...retained, capabilityId: 'mcp:duplicate' }

    expect(createNativeMcpRuntimeToolNames([retained, duplicate])).toEqual([{
      input: retained,
      name: 'mcp__server__read',
    }])
  })

  it('disambiguates built-in names that collide after sanitizing or truncation', () => {
    const seen = new Set<string>()
    const first = createNativeBuiltinRuntimeToolName(`read.${'x'.repeat(64)}`, seen)
    const second = createNativeBuiltinRuntimeToolName(`read/${'x'.repeat(64)}`, seen)

    expect(first).not.toBe(second)
    expect(isNativeRuntimeToolName(first)).toBe(true)
    expect(isNativeRuntimeToolName(second)).toBe(true)
  })
})
