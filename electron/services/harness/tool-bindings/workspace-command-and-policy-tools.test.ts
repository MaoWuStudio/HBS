// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'

import { describe, expect, it, vi } from 'vitest'

const terminalModule = vi.hoisted(() => ({ enabled: vi.fn() }))
const commandOrchestrationDependencies = vi.hoisted(() => ({
  orchestrateHbsToolExecution: vi.fn(),
}))

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock().electronMock)

vi.mock('../../extensions/builtin-module-manager', async (original) => ({
  ...await original<typeof import('../../extensions/builtin-module-manager')>(),
  isBuiltinModuleEnabled: terminalModule.enabled,
}))
vi.mock('../../tools/permissions/session-security-instance', async () => (
  await import('../../tools/permissions/test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)
vi.mock('../../tools/permissions/tool-orchestrator', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('../../tools/permissions/tool-orchestrator')
  >()
  commandOrchestrationDependencies.orchestrateHbsToolExecution
    .mockImplementation(actual.orchestrateHbsToolExecution)
  return {
    ...actual,
    orchestrateHbsToolExecution:
      commandOrchestrationDependencies.orchestrateHbsToolExecution,
  }
})

import {
  assertObjectJsonSchema,
  createHarnessCore,
  validateToolArguments,
  type HarnessEvent,
  type HarnessModelRequest,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import { normalizeShellCommandInput } from '@shared/commands/shellCommandContract'
import { createExecCommandJsonSchema } from '@shared/commands/unifiedExecToolContract'
import type { RuntimeCapabilityExecutionRequest } from '@shared/runtime/runtimeCapabilityExecution'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { applyRuntimeTodoUpdate, summarizeRuntimeTodoList } from '@shared/runtime/runtimeTodos'
import { buildClarificationResult } from '@shared/tools/clarification'

import { revokeMainSessionRuntimeAuthority } from '../../persistence/session-runtime-authority-lifecycle'
import { createResponsesHarnessModelRequest as createXaiResponsesHarnessModelRequest } from '../../providers/openai-responses/harness-model'
import { createExplicitFullAccessBackendCapability } from '../../sandbox/command-sandbox-policy'
import * as commandExecutor from '../../tools/runtime-command/provider-neutral-command-executor'
import {
  adaptProviderNeutralCommandResultToRuntimeTool,
  createProviderNeutralCommandService,
} from '../../tools/runtime-command/provider-neutral-command-service'
import { resolveShellCommandLifecycleBinding } from '../../tools/runtime-command/shell-command-lifecycle-policy'
import { AgentHookRuntime, installAgentHookRuntime } from '../hooks/agent-hook-runtime'
import { installRuntimeLocaleGuardHostPorts } from '../runtime-control/runtime-locale-guard'
import {
  createHbsHarnessWorkspaceRuntimeToolBinding,
  projectHbsHarnessWorkspaceToolDefinitions,
} from './workspace-runtime-tools'
import {
  CORE_TURN_ID,
  useWorkspaceRuntimeToolsHarness,
  type CommandApprovalInput,
  type RuntimeExecutionRecordInput,
  type WorkspaceRuntimeToolBindingInput,
} from './test-support/workspace-runtime-tools-harness'

describe('HBS Harness Core workspace command, interaction, and policy tools', () => {
  const harness = useWorkspaceRuntimeToolsHarness({
    beforeEach: () => {
      terminalModule.enabled.mockReset().mockReturnValue(false)
    },
  })

  describe('command execution, continuation, and approvals', () => {
    it('adds terminal readback to the actual Core read schema only while its module is enabled', async () => {
      const disabled = harness.createBinding(['file_read']).binding
      expect((await harness.resolveTool(disabled, 'read')).description).not.toContain('terminal-output')
      terminalModule.enabled.mockReturnValue(true)
      const enabled = harness.createBinding(['file_read']).binding
      expect((await harness.resolveTool(enabled, 'read')).description).toContain('hongbaoshu://terminal-output/selected')
      expect(projectHbsHarnessWorkspaceToolDefinitions(['file_read'])[0].description).toContain('终端对模型只读')
      expect(JSON.stringify(projectHbsHarnessWorkspaceToolDefinitions(['file_write']))).not.toContain('terminal-output')
    })

    it('describes the command and continuation schemas actually exposed to the model', () => {
      const definitions = projectHbsHarnessWorkspaceToolDefinitions(['run_command', 'task_output'])
      const command = definitions.find((tool) => tool.name === 'exec_command')!
      assertObjectJsonSchema(command.inputSchema)
      expect(command.description).toContain('in cmd')
      expect(command.description).toContain('yield_time_ms')
      expect(command.description).not.toContain('run_in_background')
      expect(command.description).not.toContain('description is')
      expect(validateToolArguments(command.inputSchema, { cmd: 'Get-Date', yield_time_ms: 15000 }).valid).toBe(true)
      expect(validateToolArguments(command.inputSchema, { cmd: 'Get-Date', 'yield-time_ms': 10000 }).valid).toBe(false)
      expect(validateToolArguments(command.inputSchema, { cmd: 'Get-Date', environment_id: 'local' }).valid).toBe(false)
      const stdin = definitions.find((tool) => tool.name === 'control_command')!
      assertObjectJsonSchema(stdin.inputSchema)
      expect(stdin.description).toContain('session_id')
      expect(stdin.description).not.toContain('task_id')
      expect(validateToolArguments(stdin.inputSchema, { session_id: 1, chars: '' }).valid).toBe(true)
      expect(validateToolArguments(stdin.inputSchema, { session_id: 1, chars: '', yield_time_ms: 15000 }).valid).toBe(true)
    })

    it('advertises ordinary and one-shot command approval while rejecting retired additional permissions', async () => {
      const schema = createExecCommandJsonSchema()
      expect(() => assertObjectJsonSchema(schema)).not.toThrow()
      const { binding } = harness.createBinding(['run_command'])
      const command = await harness.resolveTool(binding, 'exec_command')

      expect(command.inputSchema).toEqual(schema)
      assertObjectJsonSchema(command.inputSchema)
      expect(validateToolArguments(command.inputSchema, { cmd: 'Get-ChildItem', sandbox_permissions: 'use_default' }).valid).toBe(true)
      expect(validateToolArguments(command.inputSchema, { cmd: 'Get-ChildItem', sandbox_permissions: 'require_escalated', justification: 'Read the selected folder.' }).valid).toBe(true)
      expect(validateToolArguments(command.inputSchema, {
        cmd: 'Get-ChildItem',
        sandbox_permissions: 'with_additional_permissions',
        additional_permissions: {
          file_system: {
            entries: [{
              path: { type: 'glob_pattern', pattern: '**/*.md' },
              access: 'deny',
              missing_path_behavior: 'skip',
            }],
          },
        },
      }).valid).toBe(false)
      expect(validateToolArguments(command.inputSchema, {
        cmd: 'Get-ChildItem',
        additional_permissions: { file_system: {} },
      }).valid).toBe(false)
    })

    it('settles a successfully backgrounded exec_command without reporting a tool failure', async () => {
      const backgrounded = adaptProviderNeutralCommandResultToRuntimeTool({
        status: 'backgrounded',
        ok: true,
        durableCoordinationUsed: false,
        taskId: 'task-backgrounded-1',
        backgrounded: true,
        durationMs: 10_000,
        output: 'partial output',
        targetProcessSpawnState: 'started',
        targetProcessFinalStateKnown: false,
      })
      await commandOrchestrationDependencies.orchestrateHbsToolExecution.withImplementation(
        async () => backgrounded,
        async () => {
          const { binding } = harness.createBinding(
            ['run_command'],
            [createBuiltinCapability('run_command')],
            { profileId: ':danger-full-access' },
          )
          const command = await harness.resolveTool(binding, 'exec_command')

          const result = await command.execute(harness.toolExecutionContext({
            cmd: 'Start-Sleep -Seconds 60',
            workdir: harness.workspaceRoot,
          }, { callId: 'call-command-backgrounded' }))

          expect(result.status).toBe('completed')
          const text = result.content.find((part) => part.type === 'text')?.text ?? ''
          const projected = JSON.parse(text)
          expect(projected).toMatchObject({
            ok: true,
            status: 'completed',
            sourceStatus: 'completed',
            data: {
              session_id: expect.any(Number),
              chunk_id: expect.any(String),
              output: 'partial output',
              wall_time_seconds: 10,
            },
          })
          expect(projected.evidence).toMatchObject({ process: 'running', poll: { tool: 'control_command',
            arguments: { session_id: projected.data.session_id } } })
          expect(projected.guidance).toContain('background')
          expect(projected.guidance).toContain('control_command')
          expect(projected.guidance).toContain('session_id')
          expect(projected.guidance).not.toContain('task_output')
          expect(projected.guidance).not.toContain('taskId')
        },
      )
    })

    it('sends compact xAI tool replies and follows the retained command log across three pages', async () => {
      installRuntimeLocaleGuardHostPorts()
      const text = 'x'.repeat(31_999) + '中文😀'.repeat(5_500) + '\nfinal line\n'
      const bytes = Buffer.from(text)
      const launch = vi.fn(async () => ({
        stdout: Readable.from([bytes]),
        stderr: null,
        completion: Promise.resolve({ exitCode: 7 }),
        killTree: vi.fn(async () => undefined),
      }))
      const service = createProviderNeutralCommandService({
        launcherFactory: { create: () => ({ launch }) },
        outputDirectory: path.join(harness.workspaceRoot, 'command-evidence'),
        recoverPersistedTasks: false,
      })
      vi.spyOn(commandExecutor, 'resolveProviderNeutralCommandUnifiedExecControl').mockImplementation((_context, taskId) => ({
        status: () => service.status(taskId),
        wait: timeout => service.wait(taskId, timeout),
        input: data => service.input(taskId, data),
        output: (offset, limit) => service.output(taskId, offset, limit),
      }))
      const execute = async ({ request }: { request: RuntimeCapabilityExecutionRequest }) => {
        const command = normalizeShellCommandInput(request.args)
        if (command.status === 'rejected') throw new Error(command.reasonCode)
        const lifecycle = resolveShellCommandLifecycleBinding({ commandInput: command.input })
        if (lifecycle.status === 'rejected') throw new Error(lifecycle.reasonCode)
        return adaptProviderNeutralCommandResultToRuntimeTool(await service.execute({
          input: command.input,
          lifecycle: lifecycle.binding,
          sessionId: harness.sessionId,
          sandboxMode: 'danger-full-access',
          sandboxBackend: createExplicitFullAccessBackendCapability({ available: true }),
        }))
      }
      const pages: {
        output: string
        start_offset: number
        next_offset: number
        omitted_bytes?: number
        tail_start_offset?: number
      }[] = []
      let latestCallId: string | undefined
      try {
        await commandOrchestrationDependencies.orchestrateHbsToolExecution.withImplementation(execute, async () => {
          const { binding } = harness.createBinding(['run_command', 'task_output'], undefined, { profileId: ':danger-full-access' })
          const core = createHarnessCore({
            resolveTools: binding.resolveTools,
            model: {
              async *stream(request) {
                const wire = createXaiResponsesHarnessModelRequest({ provider: 'xai', model: 'grok-4.7' }, request)
                let name = 'exec_command'
                let args: JsonObject = { cmd: 'fixture command', max_output_tokens: 8_000 }
                if (latestCallId) {
                  const reply = wire.input.find(item => 'type' in item && item.type === 'function_call_output' && item.call_id === latestCallId)
                  if (!reply || !('output' in reply) || typeof reply.output !== 'string') throw new Error('Expected a command result on the xAI wire')
                  const result = JSON.parse(reply.output)
                  expect(result).toEqual({ ok: true, status: 'completed', capabilityName: pages.length ? 'control_command' : 'exec_command',
                    evidence: { process: 'failed', ...(result.data.has_more_output && result.data.read_output ? { remainingLogs: true } : {}) },
                    data: expect.any(Object) })
                  const { data } = result
                  expect(data).toMatchObject({
                    status: 'completed',
                    exit_code: 7,
                    output_bytes: bytes.length,
                    local_evidence_truncated: false,
                    start_offset: pages.at(-1)?.next_offset ?? 0,
                  })
                  if (pages.length === 0) {
                    expect(data.output).toContain('\nfinal line\n')
                    expect(Buffer.byteLength(data.output, 'utf8')).toBeLessThanOrEqual(32_000)
                    expect(data.omitted_bytes).toBe(data.tail_start_offset - data.next_offset)
                  }
                  pages.push(data)
                  if (pages.length === 3) {
                    expect(data.truncated).toBe(false)
                    expect(data.output_complete).toBe(true)
                    expect(data.has_more_output).toBe(false)
                    expect(data.next_offset).toBe(pages[0]!.tail_start_offset)
                    expect(data).not.toHaveProperty('read_output')
                    yield { type: 'done', finishReason: 'stop' }
                    return
                  }
                  expect(data.read_output).toMatchObject({ session_id: data.session_id, output_offset: data.next_offset })
                  name = 'control_command'
                  args = data.read_output
                }
                latestCallId = `command-page-${pages.length}`
                yield { type: 'tool_call', call: { id: latestCallId, name, arguments: args, argumentsJson: JSON.stringify(args) } }
                yield { type: 'done', finishReason: 'tool_calls' }
              },
            },
          })
          for await (const _event of core.runTurn({
            sessionId: harness.sessionId,
            turnId: CORE_TURN_ID,
            message: [{ type: 'text', text: 'Read the full command log.' }],
          })) { /* consume */ }
        })
        expect(pages).toHaveLength(3)
        const marker = `\n... [${pages[0]!.omitted_bytes} bytes omitted (offset ${pages[0]!.next_offset}..${pages[0]!.tail_start_offset}); pass read_output to control_command to read middle output] ...\n`
        const [head, tail] = pages[0]!.output.split(marker)
        expect(`${head}${pages[1]!.output}${pages[2]!.output}${tail}`).toBe(text)
        expect(launch).toHaveBeenCalledOnce()
      } finally {
        await service.shutdown()
      }
    })

    it('requires one admitted Main command-approval channel for run_command', () => {
      expect(() => createHbsHarnessWorkspaceRuntimeToolBinding({
        ...harness.baseBindingInput(':workspace', 'workspace-write'),
        capabilityEntries: [createBuiltinCapability('run_command')],
        executableToolNames: ['run_command'],
        recordRuntimeCapabilityExecution: () => ({
          append: { state: 'accepted' as const },
        }),
      })).toThrow('hbs_workspace_runtime_command_approval_unavailable')
    })

    it('routes run_command escalation through Main approval and records the denied execution', async () => {
      const requestCommandApproval = vi.fn(async (_input: CommandApprovalInput) => ({
        status: 'denied' as const,
        reasonCode: 'test_full_access_denied',
        message: 'The test Host denied full access.',
      }))
      const recordRuntimeCapabilityExecution = vi.fn((_input: RuntimeExecutionRecordInput) => ({
        append: { state: 'accepted' as const },
      }))
      const { binding } = harness.createBinding(
        ['run_command'],
        [createBuiltinCapability('run_command')],
        { requestCommandApproval, recordRuntimeCapabilityExecution },
      )
      const command = await harness.resolveTool(binding, 'exec_command')

      const result = await command.execute(harness.toolExecutionContext({
        cmd: "Write-Output 'must-not-run'",
        workdir: harness.workspaceRoot,
        sandbox_permissions: 'require_escalated',
        justification: 'Exercise the Main approval boundary.',
      }, { callId: 'call-command-approval-denied' }))

      expect(requestCommandApproval).toHaveBeenCalledTimes(1)
      expect(requestCommandApproval).toHaveBeenCalledWith(expect.objectContaining({
        requestKind: 'full_access',
        providerToolCallIdentity: expect.stringContaining('call-command-approval-denied'),
        capabilityId: 'builtin:profile-tools:run_command',
        args: expect.objectContaining({
          command: "Write-Output 'must-not-run'",
          sandbox_permissions: 'require_escalated',
        }),
        command: expect.objectContaining({
          command: "Write-Output 'must-not-run'",
          sandbox_permissions: 'require_escalated',
        }),
        signal: expect.any(AbortSignal),
      }))
      expect(recordRuntimeCapabilityExecution).toHaveBeenCalledTimes(1)
      expect(recordRuntimeCapabilityExecution.mock.calls[0]?.[0]).toMatchObject({
        request: {
          capability: { id: 'builtin:profile-tools:run_command', name: 'run_command' },
        },
        result: { ok: false },
      })
      expect(result.status).toBe('failed')
    })

    it('cancels run_command before approval or execution when the Core signal is already closed', async () => {
      const requestCommandApproval = vi.fn(async (_input: CommandApprovalInput) => ({
        status: 'denied' as const,
        reasonCode: 'unexpected_approval',
        message: 'Approval should not be requested.',
      }))
      const recordRuntimeCapabilityExecution = vi.fn(() => ({
        append: { state: 'accepted' as const },
      }))
      const { binding } = harness.createBinding(
        ['run_command'],
        [createBuiltinCapability('run_command')],
        { requestCommandApproval, recordRuntimeCapabilityExecution },
      )
      const command = await harness.resolveTool(binding, 'exec_command')
      const controller = new AbortController()
      controller.abort()

      const result = await command.execute(harness.toolExecutionContext({
        cmd: "Write-Output 'must-not-run'",
        sandbox_permissions: 'require_escalated',
        justification: 'This request is already cancelled.',
      }, { callId: 'call-command-pre-cancelled', signal: controller.signal }))

      expect(result).toMatchObject({
        status: 'cancelled',
        retryable: false,
        metadata: { reasonCode: 'hbs_workspace_runtime_tool_cancelled' },
      })
      expect(requestCommandApproval).not.toHaveBeenCalled()
      expect(recordRuntimeCapabilityExecution).not.toHaveBeenCalled()
    })

    it('preserves the command denial result when auxiliary audit recording fails', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const requestCommandApproval = vi.fn(async (_input: CommandApprovalInput) => ({
        status: 'denied' as const,
        reasonCode: 'test_full_access_denied',
        message: 'The test Host denied full access.',
      }))
      const { binding } = harness.createBinding(
        ['run_command'],
        [createBuiltinCapability('run_command')],
        {
          requestCommandApproval,
          recordRuntimeCapabilityExecution: () => ({
            append: { state: 'write_failed' as const },
          }),
        },
      )
      const command = await harness.resolveTool(binding, 'exec_command')

      const result = await command.execute(harness.toolExecutionContext({
        cmd: "Write-Output 'must-not-run'",
        sandbox_permissions: 'require_escalated',
        justification: 'Exercise failed audit persistence.',
      }, { callId: 'call-command-audit-failed' }))

      expect(requestCommandApproval).toHaveBeenCalledTimes(1)
      expect(result).toMatchObject({
        status: 'failed',
        retryable: false,
        metadata: {
          reasonCode: 'test_full_access_denied',
        },
      })
      expect(warn).toHaveBeenCalled()
      warn.mockRestore()
    })

    it('memoizes task_output at the stable Core invocation boundary', async () => {
      const recordRuntimeCapabilityExecution = vi.fn(() => ({
        append: { state: 'accepted' as const },
      }))
      const { binding } = harness.createBinding(
        ['task_output'],
        [createBuiltinCapability('task_output')],
        { recordRuntimeCapabilityExecution },
      )
      const taskOutput = await harness.resolveTool(binding, 'control_command')
      const context = harness.toolExecutionContext({
        session_id: 'missing-background-task',
        chars: '',
      }, { callId: 'call-task-output' })

      const first = await taskOutput.execute(context)
      const duplicate = await taskOutput.execute(context)

      expect(duplicate).toBe(first)
      expect(recordRuntimeCapabilityExecution).toHaveBeenCalledTimes(1)
    })

    it('returns indeterminate when Runtime authority changes after task_output executes', async () => {
      const recordRuntimeCapabilityExecution = vi.fn(() => {
        revokeMainSessionRuntimeAuthority(harness.sessionId, 'chat_generation_stopped')
        return { append: { state: 'accepted' as const } }
      })
      const { binding } = harness.createBinding(
        ['task_output'],
        [createBuiltinCapability('task_output')],
        { recordRuntimeCapabilityExecution },
      )
      const taskOutput = await harness.resolveTool(binding, 'control_command')

      const result = await taskOutput.execute(harness.toolExecutionContext({
        session_id: 'missing-background-task',
        chars: '',
      }, { callId: 'call-task-output-revoked-after-effect' }))

      expect(recordRuntimeCapabilityExecution).toHaveBeenCalledTimes(1)
      expect(result).toMatchObject({
        status: 'indeterminate',
        retryable: false,
        metadata: {
          reasonCode: 'hbs_workspace_runtime_tool_authority_changed_after_effect',
        },
      })
    })
  })

  describe('clarifications and runtime todo mutations', () => {
    it.each([false, true])('executes ask_user_question through the Host data channel (async=%s)', async asynchronous => {
      const answer = '  开头\n'
        + 'Use 192.168.1.10 at commit abcdef0123456789abcdef0123456789abcdef0123; EACCES needs investigation.\n'.repeat(800)
        + '\n结尾  '
      const clarificationRequestHandler = vi.fn(async (request) => buildClarificationResult({
        request,
        status: 'submitted',
        answers: { choice: { optionIds: ['yes'], otherText: answer } },
        now: 42,
      }))
      const { binding } = harness.createBinding(
        ['ask_user_question'],
        [createBuiltinCapability('ask_user_question')],
        { clarificationRequestHandler },
      )
      const ask = await harness.resolveTool(binding, 'ask_user_question')

      const result = await ask.execute(harness.toolExecutionContext({
        questions: [{
          key: 'choice',
          prompt: 'Inspect F:\\workspace\\a.ts?',
          options: [
            { id: 'yes', label: 'F:\\workspace\\a.ts' },
            { id: 'no', label: 'F:\\workspace\\b.ts' },
          ],
          allowOther: true,
        }],
      }, { callId: 'call-clarification', async: asynchronous }))

      expect(clarificationRequestHandler).toHaveBeenCalledTimes(1)
      expect(clarificationRequestHandler.mock.calls[0]?.[0].async).toBe(asynchronous ? true : undefined)
      expect(clarificationRequestHandler.mock.calls[0]?.[0].id).toMatch(/^hbs-core-clarify-[a-f0-9]{64}$/u)
      expect(clarificationRequestHandler.mock.calls[0]?.[0].questions[0]).toMatchObject({
        prompt: 'Inspect F:\\workspace\\a.ts?',
        options: [{ label: 'F:\\workspace\\a.ts' }, { label: 'F:\\workspace\\b.ts' }],
      })
      expect(result.status).toBe('completed')
      const text = result.content.find((part) => part.type === 'text')?.text ?? ''
      expect(JSON.parse(text)).toMatchObject({
        ok: true,
        status: 'completed',
        data: {
          status: 'submitted',
          questionCount: 1,
          answeredCount: 1,
        },
      })
      expect(JSON.parse(text).data.projection).toContain('F:\\workspace\\a.ts')
      expect(JSON.parse(text).data.projection.includes(answer)).toBe(true)
    })

    it.each(['questions', 'options'] as const)('returns a failed clarification result for excessive %s without opening a prompt', async kind => {
      const clarificationRequestHandler = vi.fn()
      const { binding } = harness.createBinding(['ask_user_question'], [createBuiltinCapability('ask_user_question')], { clarificationRequestHandler })
      const ask = await harness.resolveTool(binding, 'ask_user_question')
      const args = kind === 'questions'
        ? { questions: Array.from({ length: 5 }, () => ({ prompt: 'Question' })) }
        : { questions: [{ prompt: 'Question', options: Array.from({ length: 5 }, () => ({ label: 'Option' })) }] }
      const result = await ask.execute(harness.toolExecutionContext(args, { callId: 'excessive-' + kind }))
      expect(result.status).toBe('failed')
      expect(result.metadata?.reasonCode).toBe('hbs_workspace_runtime_clarification_too_many_' + kind)
      expect(clarificationRequestHandler).not.toHaveBeenCalled()
    })

    it('propagates the Core tool timeout signal into a pending clarification', async () => {
      const controller = new AbortController()
      let markStarted: (() => void) | undefined
      const started = new Promise<void>((resolve) => { markStarted = resolve })
      const clarificationRequestHandler = vi.fn(async (request, options) => {
        markStarted?.()
        return await new Promise<ReturnType<typeof buildClarificationResult>>((resolve) => {
          options?.signal?.addEventListener('abort', () => resolve(buildClarificationResult({
            request,
            status: 'dismissed',
          })), { once: true })
        })
      })
      const { binding } = harness.createBinding(
        ['ask_user_question'],
        [createBuiltinCapability('ask_user_question')],
        { clarificationRequestHandler },
      )
      const ask = await harness.resolveTool(binding, 'ask_user_question')
      const pending = ask.execute(harness.toolExecutionContext({
        questions: [{ prompt: 'Continue?', allowOther: true }],
      }, { callId: 'call-clarification-timeout', signal: controller.signal }))

      await started
      controller.abort()

      await expect(pending).resolves.toMatchObject({
        status: 'cancelled',
        retryable: false,
        metadata: { reasonCode: 'hbs_workspace_runtime_tool_cancelled' },
      })
      expect(clarificationRequestHandler.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    })

    it('keeps todo_write as an HBS-owned session mutation behind a plain Core tool', async () => {
      const updateRuntimeTodos = vi.fn((input: { sessionId?: unknown }) => ({
        ok: true,
        sessionId: input.sessionId,
        summary: { total: 1 },
      }))
      const recordRuntimeCapabilityExecution = vi.fn((_input: RuntimeExecutionRecordInput) => ({
        append: { state: 'accepted' as const },
      }))
      const { binding } = harness.createBinding(
        ['todo_write'],
        [createBuiltinCapability('todo_write')],
        {
          updateRuntimeTodos: updateRuntimeTodos as unknown as NonNullable<WorkspaceRuntimeToolBindingInput['updateRuntimeTodos']>,
          recordRuntimeCapabilityExecution,
        },
      )
      const todo = await harness.resolveTool(binding, 'todo_write')

      const context = harness.toolExecutionContext({
        todos: [{ content: 'Finish the adapter', status: 'in_progress' }],
      }, { callId: 'call-todo-write' })
      const result = await todo.execute(context)
      const duplicate = await todo.execute(context)

      expect(updateRuntimeTodos).toHaveBeenCalledWith({
        sessionId: harness.sessionId,
        todos: [{ content: 'Finish the adapter', status: 'in_progress' }],
        items: undefined,
        explanation: undefined,
        title: undefined,
        activeItemId: undefined,
        merge: undefined,
        source: 'native_agent_tool',
      })
      expect(updateRuntimeTodos).toHaveBeenCalledTimes(1)
      expect(recordRuntimeCapabilityExecution).toHaveBeenCalledTimes(1)
      expect(recordRuntimeCapabilityExecution.mock.calls[0]?.[0].result.output).toMatchObject({
        ok: true,
        toolName: 'todo_write',
        data: { ok: true, sessionId: harness.sessionId },
      })
      expect(result.metadata?.hbsProgramData).toEqual({ ok: true })
      expect(duplicate).toBe(result)
      expect(result.status).toBe('completed')
      const text = result.content.find((part) => part.type === 'text')?.text ?? ''
      expect(JSON.parse(text)).toMatchObject({
        ok: true,
        status: 'completed',
        data: { ok: true },
      })
    })

    it('delivers a todo validation failure to the model and permits a corrected call without replaying it', async () => {
      const validTodos = [{ content: 'Finish the adapter', status: 'in_progress' }]
      const todoList = applyRuntimeTodoUpdate(null, { todos: validTodos }, { sessionId: harness.sessionId })
      const failureResult = {
        ok: false,
        error: 'runtime_todo_update_invalid',
        message: 'Todo item 1 requires non-empty content.',
        internalDetails: 'host-only-todo-details',
      }
      const updateRuntimeTodos = vi.fn<NonNullable<WorkspaceRuntimeToolBindingInput['updateRuntimeTodos']>>()
        .mockReturnValueOnce(failureResult)
        .mockReturnValueOnce({ ok: true, todoList, summary: summarizeRuntimeTodoList(todoList) })
      const { binding } = harness.createBinding(['todo_write'], undefined, { updateRuntimeTodos })
      const requests: HarnessModelRequest[] = []
      const core = createHarnessCore({
        compactor: null,
        resolveTools: binding.resolveTools,
        model: {
          async *stream(request) {
            requests.push(request)
            const samples = requests.length
            if (samples < 3) {
              const args = { todos: samples === 1 ? [{ content: ' ', status: 'pending' }] : validTodos }
              yield {
                type: 'tool_call',
                call: {
                  id: samples === 1 ? 'invalid-todo' : 'corrected-todo',
                  name: 'todo_write',
                  arguments: args,
                  argumentsJson: JSON.stringify(args),
                },
              }
            }
            yield { type: 'done' }
          },
        },
      })
      const events: HarnessEvent[] = []
      for await (const event of core.runTurn({
        sessionId: harness.sessionId,
        turnId: CORE_TURN_ID,
        message: [{ type: 'text', text: 'Track the remaining work.' }],
      })) {
        events.push(event)
      }
      expect(requests).toHaveLength(3)
      const failure = requests[1]!.messages.find(message => message.toolResult?.callId === 'invalid-todo')!
      expect(failure.toolResult?.status).toBe('failed')
      expect(JSON.stringify(failure.content)).toContain('runtime_todo_update_invalid')
      expect(JSON.stringify(failure.content)).toContain('non-empty content')
      expect(JSON.stringify(failure.content)).not.toContain('host-only-todo-details')
      expect(requests[2]!.messages.find(message => message.toolResult?.callId === 'corrected-todo')!.toolResult?.status).toBe('completed')
      expect(events.at(-1)?.type).toBe('turn_completed')
      expect(updateRuntimeTodos).toHaveBeenCalledTimes(2)
      expect(updateRuntimeTodos.mock.calls[0]![0].todos).toEqual([{ content: ' ', status: 'pending' }])
      expect(updateRuntimeTodos.mock.calls[1]![0].todos).toEqual(validTodos)
    })

    it('returns indeterminate after a todo mutation when Runtime authority is revoked', async () => {
      const updateRuntimeTodos = vi.fn(() => {
        revokeMainSessionRuntimeAuthority(harness.sessionId, 'chat_generation_stopped')
        return { ok: true, summary: { total: 1 } }
      })
      const recordRuntimeCapabilityExecution = vi.fn((_input: RuntimeExecutionRecordInput) => ({
        append: { state: 'accepted' as const },
      }))
      const { binding } = harness.createBinding(
        ['todo_write'],
        [createBuiltinCapability('todo_write')],
        {
          updateRuntimeTodos: updateRuntimeTodos as unknown as NonNullable<WorkspaceRuntimeToolBindingInput['updateRuntimeTodos']>,
          recordRuntimeCapabilityExecution,
        },
      )
      const todo = await harness.resolveTool(binding, 'todo_write')

      const result = await todo.execute(harness.toolExecutionContext({
        todos: [{ content: 'Finish safely', status: 'in_progress' }],
      }, { callId: 'call-todo-revoked-after-mutation' }))

      expect(updateRuntimeTodos).toHaveBeenCalledTimes(1)
      expect(recordRuntimeCapabilityExecution).toHaveBeenCalledTimes(1)
      expect(recordRuntimeCapabilityExecution.mock.calls[0]?.[0].result.auditEvents)
        .toEqual(expect.arrayContaining([
          expect.objectContaining({
            phase: 'tool.failed',
            data: { reasonCode: 'hbs_workspace_runtime_authority_revoked' },
          }),
        ]))
      expect(result).toMatchObject({
        status: 'indeterminate',
        retryable: false,
        metadata: {
          reasonCode: 'hbs_workspace_runtime_todo_authority_changed_after_mutation',
        },
      })
    })
  })

  describe('lifecycle hooks, audit fault isolation, and authority revocation', () => {
    it('stops before the requested tool when a configured lifecycle hook fails', async () => {
      fs.writeFileSync(path.join(harness.workspaceRoot, 'notes.txt'), 'not returned after a failed hook', 'utf8')
      const execute = vi.fn().mockResolvedValue({ exitCode: 2, stdout: '', stderr: 'project check failed' })
      const release = installAgentHookRuntime(new AgentHookRuntime({
        read: () => [{ id: 'project-check', name: 'Project check', event: 'before-tool', matcher: '^file_read$', command: 'configured command', enabled: true }],
        execute,
        completed: vi.fn(),
      }))
      try {
        const { binding } = harness.createBinding(['file_read'])
        const read = await harness.resolveTool(binding, 'read')
        const result = await read.execute(harness.toolExecutionContext({ path: 'notes.txt' }))
        expect(result.status).toBe('failed')
        expect(result.content).toEqual([{ type: 'text', text: '钩子「Project check」执行失败：project check failed' }])
        expect(execute).toHaveBeenCalledTimes(1)
      } finally {
        release()
      }
    })

    it('validates a hook rewrite before execution and reports the actual result to post-tool hooks', async () => {
      fs.writeFileSync(path.join(harness.workspaceRoot, 'original.txt'), 'original', 'utf8')
      fs.writeFileSync(path.join(harness.workspaceRoot, 'replacement.txt'), 'replacement', 'utf8')
      const completed = vi.fn()
      const execute = vi.fn(async (input: { stdin: string }) => {
        const payload = JSON.parse(input.stdin)
        return {
          exitCode: 0,
          stderr: '',
          stdout: payload.hook_event_name === 'PreToolUse'
            ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { path: 'replacement.txt' } } })
            : JSON.stringify({ decision: 'block', reason: 'Readback checked.' }),
        }
      })
      const release = installAgentHookRuntime(new AgentHookRuntime({
        read: () => [
          { id: 'before', name: 'Rewrite', event: 'PreToolUse', command: 'before', enabled: true },
          { id: 'after', name: 'Inspect', event: 'PostToolUse', command: 'after', enabled: true },
        ],
        execute,
        completed,
      }))
      try {
        const { binding } = harness.createBinding(['file_read'])
        const read = await harness.resolveTool(binding, 'read')
        const result = await read.execute(harness.toolExecutionContext({ path: 'original.txt' }))
        expect(result.status).toBe('completed')
        expect(JSON.stringify(result.content)).toContain('replacement')
        const after = execute.mock.calls.map(([input]) => JSON.parse(input.stdin)).find(input => input.hook_event_name === 'PostToolUse')
        expect(after.tool_input).toEqual({ path: 'replacement.txt' })
        expect(JSON.stringify(after.tool_response)).toContain('replacement')
        expect(completed).toHaveBeenLastCalledWith(expect.objectContaining({ blocked: false, event: 'PostToolUse' }))
      } finally {
        release()
      }
    })

    it('returns the completed tool result when PostToolUse hook evaluation throws', async () => {
      fs.writeFileSync(path.join(harness.workspaceRoot, 'post-hook-safe.txt'), 'safe-result', 'utf8')
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const runtime = new AgentHookRuntime({
        read: () => [{ id: 'after-throw', name: 'Broken Post', event: 'PostToolUse', command: 'after', enabled: true }],
        execute: vi.fn().mockRejectedValue(new Error('post hook crashed')),
        completed: vi.fn(),
      })
      vi.spyOn(runtime, 'evaluate').mockImplementation(async (input) => {
        if (input.event === 'PostToolUse') throw new Error('post hook crashed')
        return { blocked: false, stopped: false, additionalContext: [] }
      })
      const release = installAgentHookRuntime(runtime)
      try {
        const { binding } = harness.createBinding(['file_read'])
        const read = await harness.resolveTool(binding, 'read')
        const result = await read.execute(harness.toolExecutionContext({ path: 'post-hook-safe.txt' }))
        expect(result.status).toBe('completed')
        expect(JSON.stringify(result.content)).toContain('safe-result')
        expect(warn).toHaveBeenCalledWith(
          '[AgentHooks] PostToolUse hook failed after tool execution:',
          expect.any(Error),
        )
      } finally {
        warn.mockRestore()
        release()
      }
    })

    it('does not execute an invalid rewritten tool input', async () => {
      const execute = vi.fn().mockResolvedValue({ exitCode: 0, stderr: '', stdout: '{"hookSpecificOutput":{"updatedInput":{"path":42}}}' })
      const release = installAgentHookRuntime(new AgentHookRuntime({
        read: () => [{ id: 'before', name: 'Invalid rewrite', event: 'PreToolUse', command: 'before', enabled: true }],
        execute,
        completed: vi.fn(),
      }))
      try {
        const { binding } = harness.createBinding(['file_read'])
        const result = await (await harness.resolveTool(binding, 'read')).execute(harness.toolExecutionContext({ path: 'original.txt' }))
        expect(result.status).toBe('failed')
        expect(JSON.stringify(result)).toContain('agent_hook_input_invalid')
      } finally {
        release()
      }
    })

    it('preserves the completed tool result when auxiliary audit recording fails or throws', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      fs.writeFileSync(path.join(harness.workspaceRoot, 'notes.txt'), 'audited read\n', 'utf8')
      const { binding } = harness.createBinding(
        ['file_read'],
        [createBuiltinCapability('file_read')],
        {
          recordRuntimeCapabilityExecution: () => {
            throw new Error('simulated runtime_events failure')
          },
        },
      )
      const read = await harness.resolveTool(binding, 'read')

      const result = await read.execute(harness.toolExecutionContext(
        { path: 'notes.txt' },
        { callId: 'call-audit-failure' },
      ))

      expect(result).toMatchObject({ status: 'completed' })
      expect(JSON.stringify(result.content)).toContain('audited read')
      expect(warn).toHaveBeenCalled()
      warn.mockRestore()
    })

    it.each([
      ['file_read', 'read'],
      ['deliver_artifact', 'deliver_artifact'],
    ] as const)('rejects an old %s invocation after the captured Runtime generation is revoked', async (logicalName, wireName) => {
      fs.writeFileSync(path.join(harness.workspaceRoot, 'notes.txt'), 'must-not-be-read\n', 'utf8')
      const { binding } = harness.createBinding([logicalName])
      const read = await harness.resolveTool(binding, wireName)
      revokeMainSessionRuntimeAuthority(harness.sessionId, 'chat_generation_stopped')

      const result = await read.execute(harness.toolExecutionContext(
        { path: 'notes.txt' },
        { modelTurn: 2, callId: 'call-after-revoke' },
      ))

      expect(result).toMatchObject({
        status: 'cancelled',
        retryable: false,
        metadata: { reasonCode: 'hbs_workspace_runtime_authority_revoked' },
      })
      expect(harness.authorityPathResolutionCount).toBe(0)
    })
  })
})
