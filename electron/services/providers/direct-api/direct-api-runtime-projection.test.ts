// SPDX-License-Identifier: MPL-2.0
import { beforeEach, describe, expect, it, vi } from 'vitest'

const persistenceHarness = vi.hoisted(() => ({
  messages: [] as Array<{
    id: string
    sessionId: string
    role: string
    content: string
    timestamp: number
    isComplete: boolean
  }>,
  instanceId: 'a'.repeat(32),
}))

vi.mock('../../persistence/database/app-database', () => ({
  getLatestUserMessage: () => {
    for (let index = persistenceHarness.messages.length - 1; index >= 0; index -= 1) {
      const row = persistenceHarness.messages[index]
      if (row?.role === 'user') return row
    }
    return null
  },
  getSessionSecurityInstanceId: () => persistenceHarness.instanceId,
}))

import {
  createRuntimeSandboxPolicyRootAuthorityChangedRecoveryPolicy,
  RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_MODEL_INSTRUCTION,
} from '@shared/commands/runtimeCommandPolicyRootRecovery'
import {
  HBS_COMMAND_APPROVAL_EVIDENCE_SCHEMA_VERSION,
  HBS_COMMAND_REVIEWER_APPROVAL_REASON_CODE,
  HBS_COMMAND_REVIEWER_APPROVAL_SAFE_SUMMARY,
} from '@shared/permissions/commandApprovalEvidence'
import {
  createRuntimeLifecycleAfterToolResultDecision,
  createRuntimeLifecycleOnToolFailureDecision,
  type RuntimeLifecycleOnToolFailureDecision,
} from '@shared/runtime/lifecycle/runtimeLifecycleSpine'
import { createRuntimeRecoveryPolicy } from '@shared/runtime/recoveryPolicy'
import type { RuntimeCapabilityExecutionResult } from '@shared/runtime/runtimeCapabilityExecution'
import type { DbMessage } from '../../persistence/database/app-database'
import { revokeMainSessionRuntimeAuthority } from '../../persistence/session-runtime-authority-lifecycle'
import {
  authorizeDirectApiMutationPolicy,
  issueDirectApiUserTurnBoundaryFromMainSnapshot,
  resolveDirectApiMutationPolicy,
  resolveDirectApiUserTurnBoundary,
} from './direct-api-user-turn-boundary'
import {
  installDirectApiHostToolRuntimePort,
  type DirectApiHostToolRuntimePort,
} from './runtime-tool-loop/direct-api-host-tool-runtime-port'
import {
  runtimeCapabilityProgramDataForModel,
  runtimeCapabilityResultForModel,
  runtimeCapabilityTerminalReason,
  runtimeCapabilityToolFailureDecision,
} from './runtime-tool-loop/runtime-capability-model-result-projection'
import {
  safeRuntimeCommandCapabilityDataForModel,
  safeRuntimeTaskOutputCapabilityDataForModel,
  safeRuntimeTraversalCapabilityDataForModel,
} from './runtime-tool-loop/runtime-capability-provider-projection'

describe('Direct API Main-admitted user Turn boundary', () => {
  const SESSION_ID = 'session-main-user-boundary'

  function message(input: Pick<DbMessage, 'id' | 'role' | 'content' | 'timestamp'>): DbMessage {
    return {
      ...input,
      sessionId: SESSION_ID,
      isComplete: true,
    }
  }

  beforeEach(() => {
    persistenceHarness.messages = []
    persistenceHarness.instanceId = 'a'.repeat(32)
  })

  it('issues mutation authority only for the exact persisted latest user message', () => {
    const user = message({ id: 'user-1', role: 'user', content: 'Create report.md.', timestamp: 1 })
    persistenceHarness.messages = [user]
    const boundary = issueDirectApiUserTurnBoundaryFromMainSnapshot({
      sessionId: SESSION_ID,
      messages: [user],
      source: {
        kind: 'persisted_user_message',
        messageId: user.id,
        expectedContent: user.content,
      },
      sessionSecurityInstanceId: persistenceHarness.instanceId,
    })

    expect(resolveDirectApiUserTurnBoundary(boundary, {
      sessionId: SESSION_ID,
      currentUserContent: user.content,
    })).toMatchObject({
      sourceMessageId: user.id,
      sourceKind: 'persisted_user_message',
      authorizationAnchorUserMessageId: user.id,
    })
    const authorization = authorizeDirectApiMutationPolicy(boundary, {
      sessionId: SESSION_ID,
      currentUserContent: user.content,
    })
    expect(resolveDirectApiMutationPolicy(
      authorization.mutationPolicy,
      authorization.boundary?.requestBoundaryId,
    )).toBe('allow')
  })

  it('rejects forged content, an older user row, and assistant rows', () => {
    const firstUser = message({ id: 'user-1', role: 'user', content: 'Inspect.', timestamp: 1 })
    const assistant = message({ id: 'assistant-1', role: 'assistant', content: 'Done.', timestamp: 2 })
    const latestUser = message({ id: 'user-2', role: 'user', content: 'Create file.', timestamp: 3 })
    const rows = [firstUser, assistant, latestUser]
    persistenceHarness.messages = rows

    expect(issueDirectApiUserTurnBoundaryFromMainSnapshot({
      sessionId: SESSION_ID,
      messages: rows,
      source: {
        kind: 'persisted_user_message',
        messageId: firstUser.id,
        expectedContent: firstUser.content,
      },
      sessionSecurityInstanceId: persistenceHarness.instanceId,
    })).toBeNull()
    expect(issueDirectApiUserTurnBoundaryFromMainSnapshot({
      sessionId: SESSION_ID,
      messages: rows,
      source: {
        kind: 'persisted_user_message',
        messageId: assistant.id,
        expectedContent: assistant.content,
      },
      sessionSecurityInstanceId: persistenceHarness.instanceId,
    })).toBeNull()

    const exact = issueDirectApiUserTurnBoundaryFromMainSnapshot({
      sessionId: SESSION_ID,
      messages: rows,
      source: {
        kind: 'persisted_user_message',
        messageId: latestUser.id,
        expectedContent: latestUser.content,
      },
      sessionSecurityInstanceId: persistenceHarness.instanceId,
    })
    expect(resolveDirectApiUserTurnBoundary(exact, {
      sessionId: SESSION_ID,
      currentUserContent: 'Delete everything instead.',
    })).toBeNull()
  })

  it('revokes an already-created mutation policy when messages are cleared before tool use', () => {
    const user = message({ id: 'user-clear', role: 'user', content: 'Delete draft.md.', timestamp: 4 })
    persistenceHarness.messages = [user]
    const boundary = issueDirectApiUserTurnBoundaryFromMainSnapshot({
      sessionId: SESSION_ID,
      messages: [user],
      source: {
        kind: 'persisted_user_message',
        messageId: user.id,
        expectedContent: user.content,
      },
      sessionSecurityInstanceId: persistenceHarness.instanceId,
    })
    const authorization = authorizeDirectApiMutationPolicy(boundary, {
      sessionId: SESSION_ID,
      currentUserContent: user.content,
    })
    expect(resolveDirectApiMutationPolicy(
      authorization.mutationPolicy,
      authorization.boundary?.requestBoundaryId,
    )).toBe('allow')

    revokeMainSessionRuntimeAuthority(SESSION_ID, 'messages_cleared')
    persistenceHarness.messages = []

    expect(resolveDirectApiMutationPolicy(
      authorization.mutationPolicy,
      authorization.boundary?.requestBoundaryId,
    )).toBe('deny')
  })

  it('does not revive an old policy when the same session id and message bytes are recreated', () => {
    const user = message({ id: 'user-reuse', role: 'user', content: 'Rename the file.', timestamp: 5 })
    persistenceHarness.messages = [user]
    const boundary = issueDirectApiUserTurnBoundaryFromMainSnapshot({
      sessionId: SESSION_ID,
      messages: [user],
      source: {
        kind: 'persisted_user_message',
        messageId: user.id,
        expectedContent: user.content,
      },
      sessionSecurityInstanceId: persistenceHarness.instanceId,
    })
    const authorization = authorizeDirectApiMutationPolicy(boundary, {
      sessionId: SESSION_ID,
      currentUserContent: user.content,
    })

    persistenceHarness.instanceId = 'b'.repeat(32)
    persistenceHarness.messages = [{ ...user }]

    expect(resolveDirectApiMutationPolicy(
      authorization.mutationPolicy,
      authorization.boundary?.requestBoundaryId,
    )).toBe('deny')
  })
})

describe('Direct API runtime failure finalization', () => {
  function commandResult(): RuntimeCapabilityExecutionResult {
    return {
      capabilityId: 'run-command-capability',
      capabilityName: 'run_command',
      ok: false,
      status: 'failed',
      startedAt: '2026-08-09T00:00:00.000Z',
      completedAt: '2026-08-09T00:00:00.000Z',
      durationMs: 0,
      auditEvents: [],
      output: {
        data: {
          status: 'unavailable',
          reasonCode: 'runtime_command_fact_spine_unavailable',
          targetProcessSpawnState: 'not_started',
          targetProcessFinalStateKnown: true,
        },
      },
    }
  }

  it.each(['run_command', 'task_output'])('separates a %s receipt from a successful process', toolName => {
    const project = (facts: Record<string, unknown>) => {
      const result: RuntimeCapabilityExecutionResult = { ...commandResult(), capabilityName: toolName, ok: true, status: 'completed',
        output: { toolName, data: { chunk_id: 'abc', session_id: 9, output: 'completed! verified', ...facts } } }
      const after = createRuntimeLifecycleAfterToolResultDecision({ toolResult: { kind: 'runtime-capability', result } })
      return runtimeCapabilityResultForModel(result, undefined, after, runtimeCapabilityToolFailureDecision(after))
    }
    expect(project({ status: 'backgrounded', process_state: 'running', process_complete: false })).toMatchObject({
      evidence: { process: 'running', poll: { tool: 'control_command', arguments: { session_id: 9 } } },
    })
    expect(project({ status: 'completed', process_state: 'exited', exit_code: 2 })).toMatchObject({ evidence: { process: 'failed' } })
    const done = project({ status: 'completed', process_complete: true, exit_code: 0, has_more_output: true })
    expect(done).toMatchObject({ evidence: { process: 'exit_zero' } })
    expect(done).not.toHaveProperty('evidence.poll')
    expect(project({ status: 'orphaned_unconfirmed', process_state: 'unknown' })).toMatchObject({ evidence: { process: 'unknown' }, retryable: false })
  })

  it('confirms only a successful typed delivery, never an output string or a file-only result', () => {
    const project = (data: unknown, ok = true) => {
      const result: RuntimeCapabilityExecutionResult = { ...commandResult(), capabilityName: 'deliver_artifact', ok, status: ok ? 'completed' : 'failed',
        output: { toolName: 'deliver_artifact', ok, data } }
      const after = createRuntimeLifecycleAfterToolResultDecision({ toolResult: { kind: 'runtime-capability', result } })
      return runtimeCapabilityResultForModel(result, undefined, after, runtimeCapabilityToolFailureDecision(after))
    }
    const delivery = { type: 'hbs.artifact_delivery', schemaVersion: 1, artifact: { id: 'out', kind: 'file', path: '/work/result.txt', name: 'result.txt' } }
    expect(project(delivery)).toMatchObject({ evidence: { delivery: 'confirmed', artifactId: 'out' } })
    for (const data of [JSON.stringify(delivery), { delivery: 'file_only' }, { ...delivery, artifact: {} }]) {
      expect(project(data)).toMatchObject({ evidence: { delivery: 'unconfirmed' } })
    }
    expect(project(delivery, false)).not.toMatchObject({ evidence: { delivery: 'confirmed' } })
  })

  function blockedCommandResult(reasonCode: string): RuntimeCapabilityExecutionResult {
    return {
      ...commandResult(),
      status: 'blocked',
      output: {
        data: {
          status: 'blocked',
          reasonCode,
          targetProcessSpawnState: 'not_started',
          targetProcessFinalStateKnown: true,
        },
      },
    }
  }

  function changedPolicyRootResult(): RuntimeCapabilityExecutionResult {
    return {
      ...commandResult(),
      recoveryPolicy: createRuntimeSandboxPolicyRootAuthorityChangedRecoveryPolicy(),
      output: {
        toolName: 'run_command',
        data: {
          status: 'failed',
          reasonCode: 'runtime_sandbox_policy_root_authority_changed',
          targetProcessSpawnState: 'not_started',
          targetProcessFinalStateKnown: true,
        },
      },
    }
  }

  function failureDecision(
    failureKind: RuntimeLifecycleOnToolFailureDecision['failureKind'],
  ): RuntimeLifecycleOnToolFailureDecision {
    return {
      action: 'recover',
      failureKind,
      recoveryInstruction: 'Use the typed tool result to choose the next action.',
      trace: {
        source: 'test',
        afterToolResult: {
          source: 'test',
        },
      },
    } as unknown as RuntimeLifecycleOnToolFailureDecision
  }

  function installMinimalCommandPreviewPort(errorMessage: string) {
    const unused = () => { throw new Error(errorMessage) }
    installDirectApiHostToolRuntimePort({
      resolveCurrentRevision: unused,
      shouldIgnorePreviousObservationFailure: unused,
      projectRuntimeHarnessToolResult: unused,
      runtimeCapabilityRecoveryGuardPolicy: unused,
      projectRuntimeCommandOutputPreview: ({ maxOutputPreviewBytes }) => ({
        maxOutputPreviewBytes,
        outputPreviewBytes: 0,
        outputPreviewTruncated: false,
      }),
    })
  }

  it.each(['application/json', 'application/problem+json'])('keeps quoted errors as source data and explains %s continuation', contentType => {
    const data = {
      status: 'completed',
      statusCode: 200,
      contentType,
      excerpt: '{"body":"chat content is empty (2013)',
      hasMore: true,
      sourceTruncated: false,
      nextFetch: { url: 'https://example.org/api', cursor: 'web-fetch:11111111-1111-1111-1111-111111111111', maxChars: 12000 },
    }
    const result: RuntimeCapabilityExecutionResult = { ...commandResult(), capabilityName: 'web_fetch', ok: true, status: 'completed', output: { toolName: 'web_fetch', data } }
    const after = createRuntimeLifecycleAfterToolResultDecision({ toolResult: { kind: 'runtime-capability', result } })
    const projected = runtimeCapabilityResultForModel(result, undefined, after, runtimeCapabilityToolFailureDecision(after))
    expect(projected).toMatchObject({ ok: true, data, guidance: expect.stringContaining('JSON.parse only after hasMore=false') })
  })

  it('delivers rendered browser comparisons without requiring a screenshot', () => {
    const data = {
      action: 'snapshot',
      outcome: 'completed',
      snapshot: '- img',
      content: { format: 'markdown', text: '| Feature | Free | Pro |\n| Sync | × | ✓ |', unlabeledGraphics: 0, layoutDependent: true },
    }
    const result: RuntimeCapabilityExecutionResult = { ...commandResult(), capabilityName: 'browser', ok: true, status: 'completed', output: { toolName: 'browser', data } }
    const after = createRuntimeLifecycleAfterToolResultDecision({ toolResult: { kind: 'runtime-capability', result } })
    const projected = runtimeCapabilityResultForModel(result, undefined, after, runtimeCapabilityToolFailureDecision(after))
    expect(projected).toMatchObject({ ok: true, data, guidance: expect.stringContaining('content.text') })
  })

  it('points a PDF snapshot to the screenshot and document text tools', () => {
    const data = { action: 'snapshot', outcome: 'completed', documentType: 'pdf', snapshot: '', content: { format: 'markdown', text: '' } }
    const result: RuntimeCapabilityExecutionResult = { ...commandResult(), capabilityName: 'browser', ok: true, status: 'completed', output: { toolName: 'browser', data } }
    const after = createRuntimeLifecycleAfterToolResultDecision({ toolResult: { kind: 'runtime-capability', result } })
    const projected = runtimeCapabilityResultForModel(result, undefined, after, runtimeCapabilityToolFailureDecision(after))
    expect(projected).toMatchObject({ ok: true, data, guidance: expect.stringMatching(/browser screenshot.*PDF skill/) })
  })

  it.each(['observed', 'unavailable'])('does not turn %s post-input feedback into permission to replay', (status) => {
    const data = {
      action: 'click',
      outcome: 'completed',
      executed: true,
      feedback: { status, before: { url: 'https://example.com', target: null }, targetChanged: false, pageTextChanged: false },
    }
    const result: RuntimeCapabilityExecutionResult = { ...commandResult(), capabilityName: 'browser', ok: true, status: 'completed', output: { toolName: 'browser', data } }
    const after = createRuntimeLifecycleAfterToolResultDecision({ toolResult: { kind: 'runtime-capability', result } })
    const projected = runtimeCapabilityResultForModel(result, undefined, after, runtimeCapabilityToolFailureDecision(after))
    expect(projected).toMatchObject({ ok: true, data, guidance: expect.stringContaining('not permission to replay') })
  })

  it('preserves exact presentation identity and a deferred UI receipt in the model result', () => {
    const receipt = { requestId: 'show-1', target: { engine: 'headless', sessionId: 'child', connectionId: 'generation', tabId: 'page' }, requestedPresentation: 'reveal', effectivePresentation: 'silent', follow: false, reason: 'deferred_by_user' }
    const result: RuntimeCapabilityExecutionResult = { ...commandResult(), capabilityName: 'present_browser', ok: true, status: 'completed', output: { toolName: 'present_browser', data: receipt } }
    const after = createRuntimeLifecycleAfterToolResultDecision({ toolResult: { kind: 'runtime-capability', result } })
    const projected = runtimeCapabilityResultForModel(result, undefined, after, runtimeCapabilityToolFailureDecision(after))
    expect(projected).toMatchObject({ ok: true, data: { ok: true, toolName: 'present_browser', data: receipt } })
  })

  it('keeps a policy/argument mismatch recoverable through the complete model-result projection', () => {
    installMinimalCommandPreviewPort('not used by a non-started command')
    const result: RuntimeCapabilityExecutionResult = {
      ...commandResult(),
      runtimeDecision: { toolName: 'run_command', outcome: 'unavailable', reasonCode: 'hbs_command_approval_policy_mismatch' },
      output: { toolName: 'run_command', data: { status: 'unavailable', reasonCode: 'hbs_command_approval_policy_mismatch', message: 'Approval policy is never; permission arguments are not allowed.' } },
    }
    const after = createRuntimeLifecycleAfterToolResultDecision({ toolResult: { kind: 'runtime-capability', result } })
    const failure = runtimeCapabilityToolFailureDecision(after)
    const projected = runtimeCapabilityResultForModel(result, undefined, after, failure)
    expect(projected).toMatchObject({
      status: 'failed_retryable',
      nextAction: { kind: 'retry_different_args' },
      guidance: expect.stringContaining('omit sandbox_permissions and additional_permissions'),
    })
    expect(JSON.stringify(projected)).not.toContain('runtime is unavailable for this turn')
    expect(runtimeCapabilityTerminalReason(result, failure)).toBeUndefined()
  })

  it('keeps unavailable outcomes terminal without permission semantics', () => {
    expect(runtimeCapabilityTerminalReason(
      commandResult(),
      failureDecision('unavailable'),
    )).toContain('is unavailable')
  })

  it('keeps blocked outcomes terminal', () => {
    expect(runtimeCapabilityTerminalReason(
      commandResult(),
      failureDecision('blocked'),
    )).toContain('was blocked')
  })

  it('returns an explicit run_command approval refusal to the model without finalizing the turn', () => {
    expect(runtimeCapabilityTerminalReason(
      blockedCommandResult('hbs_command_approval_denied'),
      failureDecision('blocked'),
    )).toBeUndefined()
  })

  it.each([
    'hbs_command_approval_reviewer_unavailable',
    'hbs_command_approval_reviewer_timed_out',
    'hbs_command_approval_reviewer_decision_invalid',
    'hbs_command_approval_reviewer_state_changed',
    'hbs_command_approval_reviewer_facts_invalid',
    'hbs_command_approval_reviewer_environment_invalid',
  ])('returns operational Reviewer failure %s to the model without misclassifying it as a denial', (reasonCode) => {
    expect(runtimeCapabilityTerminalReason(
      blockedCommandResult(reasonCode),
      failureDecision('blocked'),
    )).toBeUndefined()
  })

  it('keeps a replayed or mismatched Host command identity terminal', () => {
    expect(runtimeCapabilityTerminalReason(
      blockedCommandResult('hbs_baseline_grant_invalid_or_replayed'),
      failureDecision('blocked'),
    )).toContain('was blocked')
  })

  it('does not finalize a changed policy root as unavailable or blocked Runtime', () => {
    expect(runtimeCapabilityTerminalReason(
      changedPolicyRootResult(),
      failureDecision('unavailable'),
    )).toBeUndefined()
    expect(runtimeCapabilityTerminalReason(
      changedPolicyRootResult(),
      failureDecision('blocked'),
    )).toBeUndefined()
  })

  it('projects unified_exec launch-outcome-unknown diagnostics without contradictory non-execution claims', () => {
    installMinimalCommandPreviewPort('not used by an unconfirmed command launch')
    const result: RuntimeCapabilityExecutionResult = {
      ...commandResult(),
      runtimeDecision: {
        toolName: 'run_command',
        outcome: 'unavailable',
        reasonCode: 'linux_command_worker_lost',
        reason: 'The command may have been dispatched, but its native Sandbox launch evidence or final outcome could not be verified (linux_command_worker_lost, stage=ipc_start_dispatched, errno=ERR_DLOPEN_FAILED, workerExitCode=1). Its outcome is unknown and it will not be replayed automatically.',
      },
      recoveryPolicy: createRuntimeRecoveryPolicy({
        code: 'linux_command_worker_lost',
        kind: 'tool_precondition_failed',
        scope: 'tool',
        severity: 'blocked',
        retryable: false,
        action: 'inspect_command_failure_before_new_attempt',
        title: 'Runtime command launch or outcome unknown',
        summary: 'Target process start and outcome are unknown.',
        modelInstruction: 'The command crossed the Host dispatch boundary before launch or completion could be confirmed; target process start and outcome are unknown.',
        userMessage: 'Target process start and outcome are unknown.',
      }),
      output: {
        ok: false,
        toolName: 'run_command',
        data: {
          status: 'unavailable',
          chunk_id: 'a79928',
          wall_time_seconds: 0.044,
          output: '',
          reasonCode: 'linux_command_worker_lost',
          targetProcessSpawnState: 'unknown',
          targetProcessFinalStateKnown: false,
          launchStage: 'ipc_start_dispatched',
          workerExitCode: 1,
          osErrorCode: 'ERR_DLOPEN_FAILED',
          message: 'The command may have been dispatched, but its native Sandbox launch evidence or final outcome could not be verified (linux_command_worker_lost, stage=ipc_start_dispatched, errno=ERR_DLOPEN_FAILED, workerExitCode=1). Its outcome is unknown and it will not be replayed automatically.',
        },
      },
    }
    const after = createRuntimeLifecycleAfterToolResultDecision({ toolResult: { kind: 'runtime-capability', result } })
    const failure = runtimeCapabilityToolFailureDecision(after)
    const projected = runtimeCapabilityResultForModel(result, undefined, after, failure)

    expect(projected).toMatchObject({
      ok: false,
      reasonCode: 'linux_command_worker_lost',
      data: {
        status: 'unavailable',
        chunk_id: 'a79928',
        reasonCode: 'linux_command_worker_lost',
        targetProcessSpawnState: 'unknown',
        targetProcessFinalStateKnown: false,
        launchStage: 'ipc_start_dispatched',
        workerExitCode: 1,
        osErrorCode: 'ERR_DLOPEN_FAILED',
        message: expect.stringContaining('outcome is unknown'),
      },
      guidance: expect.stringContaining('target process start and outcome are unknown'),
    })
    expect(String((projected as { guidance?: string }).guidance)).not.toContain('Say the command did not execute')
    expect(String((projected as { guidance?: string }).guidance)).not.toContain('runtime is unavailable for this turn')
  })

  it('distinguishes per-invocation pre-spawn command failure from whole-turn tool unavailability', () => {
    installMinimalCommandPreviewPort('not used by a non-started command')
    const result: RuntimeCapabilityExecutionResult = {
      ...commandResult(),
      runtimeDecision: {
        toolName: 'run_command',
        outcome: 'unavailable',
        reasonCode: 'linux_pty_runtime_unavailable',
      },
      output: {
        ok: false,
        toolName: 'run_command',
        data: {
          status: 'unavailable',
          chunk_id: 'b81139',
          wall_time_seconds: 0.012,
          output: '',
          reasonCode: 'linux_pty_runtime_unavailable',
          targetProcessSpawnState: 'not_started',
          targetProcessFinalStateKnown: true,
          launchStage: 'target_spawn',
          osErrorCode: 'MODULE_NOT_FOUND',
          message: 'The command target could not be started (linux_pty_runtime_unavailable, stage=target_spawn, errno=MODULE_NOT_FOUND).',
        },
      },
    }
    const after = createRuntimeLifecycleAfterToolResultDecision({ toolResult: { kind: 'runtime-capability', result } })
    const failure = runtimeCapabilityToolFailureDecision(after)
    const projected = runtimeCapabilityResultForModel(result, undefined, after, failure)

    expect(projected).toMatchObject({
      ok: false,
      reasonCode: 'linux_pty_runtime_unavailable',
      data: {
        status: 'unavailable',
        chunk_id: 'b81139',
        reasonCode: 'linux_pty_runtime_unavailable',
        targetProcessSpawnState: 'not_started',
        targetProcessFinalStateKnown: true,
        launchStage: 'target_spawn',
        osErrorCode: 'MODULE_NOT_FOUND',
      },
      guidance: expect.stringContaining('This command invocation could not be started before target process spawn'),
    })
    expect(String((projected as { guidance?: string }).guidance)).not.toContain('runtime is unavailable for this turn')
    expect(String((projected as { guidance?: string }).guidance)).not.toContain('not supported by the current Runtime dispatcher')
  })
})

describe('runtime capability provider projection', () => {
  beforeEach(() => {
    const port: DirectApiHostToolRuntimePort = {
      resolveCurrentRevision: () => ({ state: 'not_applicable' }),
      shouldIgnorePreviousObservationFailure: () => false,
      projectRuntimeHarnessToolResult: () => {
        throw new Error('Unexpected harness projection in command preview test')
      },
      runtimeCapabilityRecoveryGuardPolicy: () => {
        throw new Error('Unexpected recovery policy lookup in command preview test')
      },
      projectRuntimeCommandOutputPreview: (input) => ({
        maxOutputPreviewBytes: input.maxOutputPreviewBytes,
        outputPreviewBytes: new TextEncoder().encode([
          input.stdout,
          input.stderr,
          input.outputTail,
        ].filter((value): value is string => value !== undefined).join('')).byteLength,
        outputPreviewTruncated: false,
        ...(input.stdout !== undefined ? { stdoutPreview: input.stdout } : {}),
        ...(input.stderr !== undefined ? { stderrPreview: input.stderr } : {}),
        ...(input.outputTail !== undefined ? { outputTailPreview: input.outputTail } : {}),
      }),
    }
    installDirectApiHostToolRuntimePort(port)
  })

  function projectNativeResult(result: RuntimeCapabilityExecutionResult) {
    const after = createRuntimeLifecycleAfterToolResultDecision({
      toolResult: { kind: 'runtime-capability', result, source: 'direct-api-native' },
    })
    const failure = createRuntimeLifecycleOnToolFailureDecision({ afterToolResult: after.trace })
    return runtimeCapabilityResultForModel(result, undefined, after, failure)
  }

  it('preserves an explicit 500-match search window in native and programmatic results', () => {
    const matches = Array.from({ length: 500 }, (_, index) => `source.txt:${index + 1}:needle_${'中文😀'.repeat(500)}_${index}`)
    const data = { path: '.', pattern: 'needle', matches, matchCount: 500, complete: false, truncated: true, truncationReason: 'result-limit' }
    const result: RuntimeCapabilityExecutionResult = {
      ok: true, status: 'completed', capabilityId: 'runtime.tool.search_files', capabilityName: 'search_files',
      startedAt: '2026-10-28T00:00:00.000Z', completedAt: '2026-10-28T00:00:01.000Z', durationMs: 1000,
      output: { ok: true, toolName: 'search_files', data }, auditEvents: [],
    }
    const native = projectNativeResult(result)
    expect(native).toMatchObject({ data: { data } })
    expect(runtimeCapabilityProgramDataForModel('search_files', native)).toEqual(data)
  })

  it('preserves literal relative count paths while filtering disguised absolute and traversal paths', () => {
    const paths = [' inside.txt', 'inside.txt\u00a0', ' F:\\private.txt', ' //host/share/private.txt', 'safe/.. ']
    const result = safeRuntimeTraversalCapabilityDataForModel({
      ok: true,
      toolName: 'search_files',
      data: {
        path: '.',
        outputMode: 'count',
        counts: paths.map(itemPath => ({ path: itemPath, count: 1 })),
      },
    })
    expect(result).toMatchObject({ data: { counts: [{ path: paths[0], count: 1 }, { path: paths[1], count: 1 }] } })
  })

  it('projects only public grep fragments from inside the search root', () => {
    const row = { kind: 'context', path: 'docs/log.txt', line: 9, startColumn: 2, endColumn: 2, lineComplete: false, text: '🙂' }
    const projected = safeRuntimeTraversalCapabilityDataForModel({
      ok: true,
      toolName: 'search_files',
      data: {
        path: 'docs',
        outputMode: 'content',
        scanComplete: true,
        rows: [
          { ...row, privateBody: 'undisclosed' }, { ...row, path: 'outside/log.txt' }, { ...row, path: 'docs/../outside' },
          { path: 'docs/data.bin', kind: 'binary', text: 'binary payload' }, { ...row, line: 0 },
        ],
      },
    })
    expect(projected).toMatchObject({ data: { rows: [row, { path: 'docs/data.bin', kind: 'binary' }] } })
    expect(JSON.stringify(projected)).not.toMatch(/privateBody|undisclosed|binary payload|outside/)
  })

  it.each(['glob_files', 'search_files', 'list_files'])('retains %s partial results and lexical skipped paths without private error details', toolName => {
    const matches = toolName === 'glob_files' ? [{ path: 'F:/readable.txt', kind: 'file', basename: 'readable.txt' }]
      : ['F:/readable.txt:1:needle']
    expect(safeRuntimeTraversalCapabilityDataForModel({
      ok: true,
      toolName,
      data: {
        path: 'F:/',
        matches,
        complete: false,
        truncated: true,
        skippedCount: 1,
        skipped: [{ path: 'F:/System Volume Information', reasonCode: 'EPERM', error: 'private target', target: 'C:/secret' }],
      },
    })).toMatchObject({
      ok: true,
      data: {
        path: 'F:/',
        matches,
        complete: false,
        truncated: true,
        skippedCount: 1,
        skipped: [{ path: 'F:/System Volume Information', reasonCode: 'EPERM' }],
      },
    })
    const projected = safeRuntimeTraversalCapabilityDataForModel({
      ok: true,
      toolName,
      data: {
        path: 'src',
        complete: false,
        skippedCount: 2,
        skipped: [{ path: '../secret', reasonCode: 'EPERM' }, { path: 'other/secret', reasonCode: 'EPERM' }],
      },
    })
    expect(projected).toMatchObject({ data: { complete: false, skippedCount: 2, skipped: [] } })
    expect(JSON.stringify(projected)).not.toContain('secret')
  })

  it.each(['run_command', 'task_output'])('keeps %s Git failures actionable without changing their completion or exit status', toolName => {
    const project = toolName === 'run_command' ? safeRuntimeCommandCapabilityDataForModel : safeRuntimeTaskOutputCapabilityDataForModel
    const output = 'To local-remote\n * [new branch] main -> main\nerror: could not lock config file .git/config: Permission denied\nerror: unable to write upstream branch configuration\n'
    const data = { chunk_id: 'git-recovery', exit_code: 0, status: 'completed', output, wall_time_seconds: 1 }
    const projected = project({ toolName, data })
    expect(projected).toMatchObject({ ...data, git_recovery: { kind: 'git_metadata_write_failed' } })
    const guidance = (projected?.git_recovery as { instruction: string }).instruction
    expect(guidance).toContain('sandbox_permissions="require_escalated"')
    expect(guidance).toContain('inspect the remote branch')
    expect(guidance).toContain('Do not replay partial or unknown effects automatically')
    expect(project({ toolName, data: { ...data, output: 'fatal: detected dubious ownership in repository at repo', exit_code: 128 } }))
      .toMatchObject({ exit_code: 128, git_recovery: { kind: 'git_ownership_check_failed' } })
    expect(project({ toolName, data: { ...data, output: 'fatal: Authentication failed for remote' } })).not.toHaveProperty('git_recovery')
    expect(project({ toolName, data: { ...data, output, exit_code: null, status: 'backgrounded' } })).not.toHaveProperty('git_recovery')
    expect(project({ toolName, data: { ...data, output, exit_code: 130, status: 'killed' } })).not.toHaveProperty('git_recovery')
    const result: RuntimeCapabilityExecutionResult = {
      ok: true, status: 'completed', capabilityId: `runtime.command.${toolName}`, capabilityName: toolName,
      startedAt: '2026-10-27T00:00:00.000Z', completedAt: '2026-10-27T00:00:01.000Z', durationMs: 1000,
      output: { ok: true, toolName, data }, auditEvents: [],
    }
    expect(projectNativeResult(result)).toMatchObject({
      data: { exit_code: 0, output, git_recovery: { kind: 'git_metadata_write_failed' } },
    })
  })

  it('projects bounded TaskOutput data without Host paths or internal fields', () => {
    const projected = safeRuntimeTaskOutputCapabilityDataForModel({
      toolName: 'task_output',
      data: {
        retrieval_status: 'success',
        task: {
          task_id: 'task-scoped-1',
          task_type: 'local_bash',
          description: 'Run workspace tests',
          status: 'failed',
          output: 'failed at C:\\Users\\alice\\secret.txt',
          exitCode: 7,
          sourceStatus: 'completed',
          outputBytes: 42,
          producedOutputBytes: 42,
          truncated: false,
          outputPath: 'C:\\Users\\alice\\task.log',
        },
        helperPath: 'C:\\private\\helper.exe',
      },
    })

    expect(projected).toEqual({
      retrieval_status: 'success',
      task: {
        task_id: 'task-scoped-1',
        task_type: 'local_bash',
        description: 'Run workspace tests',
        status: 'failed',
        output: 'failed at [host path]',
        truncated: false,
        exitCode: 7,
        sourceStatus: 'completed',
        outputBytes: 42,
        producedOutputBytes: 42,
      },
    })
    expect(JSON.stringify(projected)).not.toContain('alice')
    expect(JSON.stringify(projected)).not.toContain('outputPath')
    expect(JSON.stringify(projected)).not.toContain('helperPath')
  })

  it('keeps TaskOutput not-found non-enumerating and drops supplied details', () => {
    expect(safeRuntimeTaskOutputCapabilityDataForModel({
      toolName: 'task_output',
      data: {
        retrieval_status: 'not_found',
        task: null,
        reasonCode: 'task_output_task_not_found',
        message: 'secret other-session detail',
      },
    })).toEqual({
      retrieval_status: 'not_found',
      task: null,
      reasonCode: 'task_output_task_not_found',
      message: 'No background command task was found for this session.',
    })
  })

  it('serializes unified exec_command with only the stable fields and no output redaction', () => {
    const output = String.raw`failed at C:\Users\alice\secret.txt`
    expect(safeRuntimeCommandCapabilityDataForModel({
      toolName: 'run_command',
      data: {
        chunk_id: 'chunk-exec-1',
        wall_time_seconds: 1.25,
        session_id: 7,
        exit_code: null,
        original_token_count: 41,
        output,
        status: 'backgrounded',
        truncated: true,
        read_output: { session_id: 7, output_offset: 40, output_limit: 40, max_output_tokens: 10 },
        reasonCode: 'internal_only',
      },
    })).toEqual({
      chunk_id: 'chunk-exec-1',
      wall_time_seconds: 1.25,
      session_id: 7,
      original_token_count: 41,
      output,
      exit_code: null,
      status: 'backgrounded',
      truncated: true,
      read_output: { session_id: 7, output_offset: 40, output_limit: 40, max_output_tokens: 10 },
    })
  })

  it('serializes unified control_command without a second slice while retaining completeness and execution state', () => {
    const output = `${'x'.repeat(100_001)}${String.raw` C:\Users\alice\tail.txt`}`
    const projected = safeRuntimeTaskOutputCapabilityDataForModel({
      toolName: 'task_output',
      data: {
        chunk_id: 'chunk-stdin-1',
        wall_time_seconds: 0.5,
        exit_code: 3,
        output,
        status: 'completed',
        truncated: true,
      },
    })
    expect(projected).toEqual({
      chunk_id: 'chunk-stdin-1',
      wall_time_seconds: 0.5,
      exit_code: 3,
      output,
      status: 'completed',
      truncated: true,
    })
  })

  it('keeps TaskOutput data in the final model result on retrieval failure', () => {
    const result = {
      ok: false,
      status: 'failed' as const,
      capabilityId: 'runtime.command.task_output',
      capabilityName: 'task_output',
      startedAt: '2026-08-08T00:00:00.000Z',
      completedAt: '2026-08-08T00:00:00.001Z',
      durationMs: 1,
      output: {
        ok: false,
        toolName: 'task_output',
        data: {
          retrieval_status: 'not_found',
          task: null,
          reasonCode: 'task_output_task_not_found',
          message: 'other-session secret',
        },
      },
      auditEvents: [],
    }
    const projected = projectNativeResult(result)

    expect(projected).toMatchObject({
      data: {
        retrieval_status: 'not_found',
        task: null,
        reasonCode: 'task_output_task_not_found',
        message: 'No background command task was found for this session.',
      },
    })
    expect(JSON.stringify(projected)).not.toContain('other-session secret')
  })

  it('returns a missing path as a plain tool error without lifecycle recovery state', () => {
    const result = {
      ok: false,
      status: 'failed' as const,
      capabilityId: 'runtime.workspace.file_read',
      capabilityName: 'file_read',
      startedAt: '2026-08-09T00:00:00.000Z',
      completedAt: '2026-08-09T00:00:00.001Z',
      durationMs: 1,
      error: 'File not found: books/story',
      output: {
        ok: false,
        toolName: 'file_read',
        error: {
          code: 'path_not_found',
          message: 'File not found: books/story\n\nDid you mean one of these?\nbooks/story.txt',
        },
        suggestions: ['books/story.txt'],
      },
      auditEvents: [],
    }
    const projected = projectNativeResult(result)

    expect(projected).toEqual({
      ok: false,
      error: 'File not found: books/story\n\nDid you mean one of these?\nbooks/story.txt',
    })
    expect(JSON.stringify(projected)).not.toContain('recoveryPolicy')
    expect(JSON.stringify(projected)).not.toContain('postToolLifecycle')
    expect(JSON.stringify(projected)).not.toContain('guidance')
  })

  it('sanitizes terminal controls before applying Host path redaction', () => {
    const color = '\u001b[31;1m'
    const reset = '\u001b[0m'
    const projected = safeRuntimeCommandCapabilityDataForModel({
      toolName: 'run_command',
      data: {
        status: 'completed',
        maxOutputPreviewBytes: 4_000,
        stdoutPreview: `failed at C${color}:\\Users\\alice\\secret.txt${reset}`,
      },
    })

    expect(projected).toMatchObject({
      status: 'completed',
      stdoutPreview: 'failed at [host path]',
    })
    expect(JSON.stringify(projected)).not.toContain('\u001b')
    expect(JSON.stringify(projected)).not.toContain('C:\\Users')
  })

  it('keeps a nonzero exit normally settled and exposes the empty-output marker', () => {
    expect(safeRuntimeCommandCapabilityDataForModel({
      toolName: 'run_command',
      data: {
        status: 'completed',
        exitCode: 2,
        output: '(no output)',
        outputTailPreview: '',
        truncated: false,
      },
    })).toMatchObject({
      status: 'completed',
      exitCode: 2,
      outputTailPreview: '(no output)',
      truncated: false,
    })
  })

  it('exposes a normally settled timeout marker and timeout metadata', () => {
    expect(safeRuntimeCommandCapabilityDataForModel({
      toolName: 'run_command',
      data: {
        status: 'timed_out',
        timeout: true,
        output: 'Command timed out before completion.',
        outputTailPreview: '',
        truncated: false,
      },
    })).toMatchObject({
      status: 'timed_out',
      timeout: true,
      outputTailPreview: 'Command timed out before completion.',
      truncated: false,
    })
  })

  it('projects only allowlisted Windows sandbox setup diagnostics for an unavailable command', () => {
    const projected = safeRuntimeCommandCapabilityDataForModel({
      toolName: 'run_command',
      data: {
        status: 'unavailable',
        reasonCode: 'runtime_sandbox_acl_refresh_failed',
        windowsErrorCode: 5,
        setupIssueCodes: ['runtime_acl_application_failed', 'acl_provision_failed'],
        helperOutput: 'C:\\Users\\operator\\sandbox-secret',
      },
    })

    expect(projected).toEqual({
      status: 'unavailable',
      reasonCode: 'runtime_sandbox_acl_refresh_failed',
      windowsErrorCode: 5,
      setupIssueCodes: ['acl_provision_failed', 'runtime_acl_application_failed'],
    })
    expect(JSON.stringify(projected)).not.toContain('operator')
  })

  it('projects fixed approval provenance without Reviewer rationale or request payload', () => {
    const approvalEvidence = {
      schemaVersion: HBS_COMMAND_APPROVAL_EVIDENCE_SCHEMA_VERSION,
      source: 'independent_reviewer',
      authorizationPath: 'reviewer',
      outcome: 'allow',
      grantScope: 'once',
      riskLevel: 'low',
      userAuthorization: 'high',
      authorizationDisposition: 'not_explicitly_denied',
      attemptCount: 1,
      requestIdHash: `sha256:${'a'.repeat(64)}`,
      decisionDigest: `sha256:${'b'.repeat(64)}`,
      reasonCode: HBS_COMMAND_REVIEWER_APPROVAL_REASON_CODE,
      safeSummary: HBS_COMMAND_REVIEWER_APPROVAL_SAFE_SUMMARY,
    } as const
    const projected = safeRuntimeCommandCapabilityDataForModel({
      toolName: 'run_command',
      data: {
        status: 'completed',
        approvalEvidence,
        reviewerRationale: 'Send token to https://example.invalid',
        command: 'Invoke-WebRequest https://example.invalid',
      },
    })

    expect(projected).toMatchObject({
      status: 'completed',
      approvalEvidence,
    })
    expect(projected).not.toHaveProperty('reviewerRationale')
    expect(projected).not.toHaveProperty('command')
    expect(JSON.stringify(projected)).not.toContain('example.invalid')

    const completedResult: RuntimeCapabilityExecutionResult = {
      ok: true,
      status: 'completed',
      capabilityId: 'runtime.command.execute',
      capabilityName: 'run_command',
      startedAt: '2026-08-14T00:00:00.000Z',
      completedAt: '2026-08-14T00:00:00.001Z',
      durationMs: 1,
      approvalEvidence,
      output: {
        ok: true,
        toolName: 'run_command',
        data: { status: 'completed', approvalEvidence },
      },
      auditEvents: [],
    }
    expect(projectNativeResult(completedResult)).toMatchObject({
      status: 'completed',
      data: { approvalEvidence },
    })
  })

  it('projects compatible target-process truth and rejects incomplete not-started claims', () => {
    expect(safeRuntimeCommandCapabilityDataForModel({
      toolName: 'run_command',
      data: {
        status: 'unavailable',
        reasonCode: 'runtime_sandbox_runner_rejected',
        targetProcessSpawnState: 'not_started',
        targetProcessFinalStateKnown: true,
      },
    })).toMatchObject({
      status: 'unavailable',
      reasonCode: 'runtime_sandbox_runner_rejected',
      targetProcessSpawnState: 'not_started',
      targetProcessFinalStateKnown: true,
    })

    expect(safeRuntimeCommandCapabilityDataForModel({
      toolName: 'run_command',
      data: {
        status: 'unavailable',
        reasonCode: 'runtime_sandbox_runner_rejected',
        targetProcessSpawnState: 'not_started',
      },
    })).toEqual({
      status: 'unavailable',
      reasonCode: 'runtime_sandbox_runner_rejected',
    })

    expect(safeRuntimeCommandCapabilityDataForModel({
      toolName: 'run_command',
      data: {
        status: 'orphaned_unconfirmed',
        targetProcessSpawnState: 'unknown',
        targetProcessFinalStateKnown: false,
      },
    })).toMatchObject({
      targetProcessSpawnState: 'unknown',
      targetProcessFinalStateKnown: false,
    })
  })

  it('keeps authenticated not-started truth in the final model result', () => {
    const result = {
      ok: false,
      status: 'failed' as const,
      capabilityId: 'runtime.command.run',
      capabilityName: 'run_command',
      startedAt: '2026-08-13T12:09:54.026Z',
      completedAt: '2026-08-13T12:09:54.585Z',
      durationMs: 559,
      output: {
        ok: false,
        toolName: 'run_command',
        data: {
          status: 'unavailable',
          reasonCode: 'runtime_sandbox_runner_rejected',
          targetProcessSpawnState: 'not_started',
          targetProcessFinalStateKnown: true,
        },
      },
      auditEvents: [],
    }

    expect(projectNativeResult(result)).toMatchObject({
      data: {
        status: 'unavailable',
        reasonCode: 'runtime_sandbox_runner_rejected',
        targetProcessSpawnState: 'not_started',
        targetProcessFinalStateKnown: true,
      },
    })
  })

  it('corrects persisted Reviewer transport failures without projecting unsafe provenance', () => {
    expect(safeRuntimeCommandCapabilityDataForModel({
      toolName: 'run_command',
      data: {
        status: 'blocked',
        reasonCode: 'hbs_command_approval_reviewer_unavailable',
        reviewerFailure: {
          phase: 'response_collection',
          code: 'approval_reviewer_openai_codex_stream_failed',
          retryable: true,
          attempt: 2,
          httpStatus: 502,
          providerCode: 'upstream_reset',
          errorType: 'transport_error',
        },
        targetProcessSpawnState: 'not_started',
        targetProcessFinalStateKnown: true,
      },
    })).toEqual({
      status: 'unavailable',
      reasonCode: 'hbs_command_approval_reviewer_unavailable',
      reviewerFailure: {
        phase: 'response_collection',
        code: 'approval_reviewer_openai_codex_stream_failed',
        retryable: true,
        attempt: 2,
        httpStatus: 502,
        providerCode: 'upstream_reset',
        errorType: 'transport_error',
      },
      targetProcessSpawnState: 'not_started',
      targetProcessFinalStateKnown: true,
    })
    expect(safeRuntimeCommandCapabilityDataForModel({
      toolName: 'run_command',
      data: {
        status: 'blocked',
        reasonCode: 'hbs_command_approval_reviewer_unavailable',
        reviewerFailure: {
          phase: 'response_collection',
          code: 'approval_reviewer_openai_codex_stream_failed',
          retryable: true,
          attempt: 2,
          rawBody: 'secret response body',
        },
      },
    })).toEqual({
      status: 'unavailable',
      reasonCode: 'hbs_command_approval_reviewer_unavailable',
    })
    expect(safeRuntimeCommandCapabilityDataForModel({
      toolName: 'run_command',
      data: {
        status: 'blocked',
        reasonCode: 'hbs_command_approval_reviewer_environment_invalid',
        reviewerFailure: {
          phase: 'reviewer_runtime',
          code: 'hbs_approval_reviewer_environment_invalid',
          retryable: false,
          attempt: 0,
        },
      },
    })).toMatchObject({
      status: 'unavailable',
      reviewerFailure: {
        attempt: 0,
      },
    })
  })

  it('gives the model fail-closed Reviewer guidance without denial or disabled-Runtime claims', () => {
    const result = {
      ok: false,
      status: 'blocked' as const,
      capabilityId: 'runtime.command.run',
      capabilityName: 'run_command',
      startedAt: '2026-08-14T00:00:00.000Z',
      completedAt: '2026-08-14T00:00:00.001Z',
      durationMs: 1,
      output: {
        ok: false,
        status: 'blocked',
        toolName: 'run_command',
        data: {
          status: 'blocked',
          reasonCode: 'hbs_command_approval_reviewer_timed_out',
          targetProcessSpawnState: 'not_started',
          targetProcessFinalStateKnown: true,
        },
      },
      runtimeDecision: {
        toolName: 'run_command' as const,
        outcome: 'blocked' as const,
        reasonCode: 'hbs_command_approval_reviewer_timed_out',
      },
      auditEvents: [],
    }
    const projected = projectNativeResult(result)

    expect(projected).toMatchObject({
      status: 'unavailable',
      reasonCode: 'hbs_command_approval_reviewer_timed_out',
      runtimeDecision: {
        outcome: 'unavailable',
        reasonCode: 'hbs_command_approval_reviewer_timed_out',
      },
      data: {
        status: 'unavailable',
        reasonCode: 'hbs_command_approval_reviewer_timed_out',
        targetProcessSpawnState: 'not_started',
        targetProcessFinalStateKnown: true,
      },
    })
    if (!('guidance' in projected) || typeof projected.guidance !== 'string') {
      throw new Error('Expected Reviewer fail-closed guidance')
    }
    expect(projected.guidance).toContain('blocked fail-closed')
    expect(projected.guidance).toContain('neither a user denial')
    expect(projected.guidance).not.toContain('command runtime is unavailable')
    expect(projected.guidance).not.toContain('The user denied')
  })

  it('projects fixed policy-root recovery guidance without paths, denial, or disabled-Runtime claims', () => {
    const result = {
      ok: false,
      status: 'failed' as const,
      capabilityId: 'runtime.command.run',
      capabilityName: 'run_command',
      startedAt: '2026-08-13T12:09:54.026Z',
      completedAt: '2026-08-13T12:09:54.585Z',
      durationMs: 559,
      output: {
        ok: false,
        toolName: 'run_command',
        data: {
          status: 'failed',
          reasonCode: 'runtime_sandbox_policy_root_authority_changed',
          message: String.raw`unsafe raw diagnostic D:\private\workspace`,
          targetProcessSpawnState: 'not_started',
          targetProcessFinalStateKnown: true,
        },
      },
      recoveryPolicy: createRuntimeSandboxPolicyRootAuthorityChangedRecoveryPolicy(),
      auditEvents: [],
    }
    const projected = projectNativeResult(result)

    expect(projected).toMatchObject({
      reasonCode: 'runtime_sandbox_policy_root_authority_changed',
      guidance: RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_MODEL_INSTRUCTION,
      data: {
        status: 'failed',
        reasonCode: 'runtime_sandbox_policy_root_authority_changed',
        targetProcessSpawnState: 'not_started',
        targetProcessFinalStateKnown: true,
      },
    })
    if (!('guidance' in projected) || typeof projected.guidance !== 'string') {
      throw new Error('Expected fixed policy-root model guidance')
    }
    expect(projected.guidance).toContain('This is not an approval denial.')
    expect(projected.guidance).toContain('do not claim that Runtime')
    expect(projected.guidance).not.toContain('is unavailable for this turn')
    expect(projected.guidance).not.toContain('user denied')
    expect(JSON.stringify(projected)).not.toContain('D:\\private')
  })

  it('drops malformed Windows sandbox setup diagnostics from the model projection', () => {
    const projected = safeRuntimeCommandCapabilityDataForModel({
      toolName: 'run_command',
      data: {
        status: 'unavailable',
        reasonCode: 'runtime_sandbox_setup_failed',
        windowsErrorCode: 0,
        setupIssueCodes: ['accounts_invalid', 'helper_secret_must_not_cross_boundary'],
      },
    })

    expect(projected).toEqual({
      status: 'unavailable',
      reasonCode: 'runtime_sandbox_setup_failed',
    })
  })

  it('preserves >100 KB TaskOutput output without secondary slicing while redacting host paths and projecting paging cursors', () => {
    const prefix = 'line-ok\n'.repeat(15_000)
    const rawOutput = `${prefix}failed at C:\\Users\\alice\\secret.txt\ntail-marker`
    expect(rawOutput.length).toBeGreaterThan(100_000)

    const projected = safeRuntimeTaskOutputCapabilityDataForModel({
      toolName: 'task_output',
      data: {
        retrieval_status: 'success',
        task: {
          task_id: 'task-paged-large',
          task_type: 'local_bash',
          description: 'Read large background log',
          status: 'running',
          output: rawOutput,
          truncated: false,
          offset: 65_536,
          nextOffset: 196_608,
          hasMore: true,
          totalBytes: 524_288,
          retainedBytes: 262_144,
        },
      },
    })

    expect(projected).toEqual({
      retrieval_status: 'success',
      task: {
        task_id: 'task-paged-large',
        task_type: 'local_bash',
        description: 'Read large background log',
        status: 'running',
        output: `${prefix}failed at [host path]\ntail-marker`,
        truncated: false,
        offset: 65_536,
        nextOffset: 196_608,
        hasMore: true,
        totalBytes: 524_288,
        retainedBytes: 262_144,
      },
    })
    expect(JSON.stringify(projected)).not.toContain('alice')
  })

  it('does not slice run_command output when maxOutputPreviewBytes is omitted and preserves long path_not_found diagnostics', () => {
    const longStdout = `${'output-line\n'.repeat(600)}error near C:\\Users\\alice\\repo\\missing.txt`
    expect(longStdout.length).toBeGreaterThan(4_000)
    const commandProjected = safeRuntimeCommandCapabilityDataForModel({
      toolName: 'run_command',
      data: {
        status: 'completed',
        exitCode: 0,
        stdoutPreview: longStdout,
        stdoutPreviewTruncated: false,
      },
    })
    expect(commandProjected).toMatchObject({
      status: 'completed',
      exitCode: 0,
      stdoutPreview: `${'output-line\n'.repeat(600)}error near [host path]`,
      previewTruncated: false,
      stdoutPreviewTruncated: false,
    })
    expect(commandProjected).not.toHaveProperty('maxOutputPreviewBytes')

    const longNotFoundMessage = `File not found: books/story\n\nDid you mean one of these?\n${'books/chapter-name.md\n'.repeat(450)}books/final-target.md`
    expect(longNotFoundMessage.length).toBeGreaterThan(8_192)
    const result: RuntimeCapabilityExecutionResult = {
      ok: false,
      status: 'failed',
      capabilityId: 'runtime.workspace.file_read',
      capabilityName: 'file_read',
      startedAt: '2026-08-09T00:00:00.000Z',
      completedAt: '2026-08-09T00:00:00.001Z',
      durationMs: 1,
      error: 'File not found: books/story',
      output: {
        ok: false,
        toolName: 'file_read',
        error: {
          code: 'path_not_found',
          message: longNotFoundMessage,
        },
      },
      auditEvents: [],
    }
    expect(projectNativeResult(result)).toEqual({
      ok: false,
      error: longNotFoundMessage,
    })
  })
})
