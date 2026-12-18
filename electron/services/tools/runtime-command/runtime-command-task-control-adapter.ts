// SPDX-License-Identifier: MPL-2.0
import { projectRuntimeCommandOutputPreview } from './runtime-command-output-preview'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'

import {
  optionalStringArg,
  withoutUndefined,
} from '../workspace-files/structured-tool-arguments'
import { projectRuntimeCommandProviderStatusOnly } from './runtime-command-provider-output-redaction'
import {
  listRuntimeCommandTasks,
  subscribeRuntimeCommandTaskUpdates,
} from './runtime-command-task-registry'
import type { RuntimeCommandTaskSnapshot } from './runtime-command-task-contracts'
import type {
  SandboxCommandTaskOutput,
  SandboxCommandTaskSnapshot,
} from './sandbox-command-task-manager'

const OUTCOME_UNKNOWN_MESSAGE =
  'The Host cannot confirm this command\'s final outcome. It will not be replayed automatically.'

export interface ProviderNeutralCommandTaskControl {
  readonly taskId: string
  status(): Readonly<SandboxCommandTaskSnapshot>
  output(afterOffset?: number, maxBytes?: number): Promise<Readonly<SandboxCommandTaskOutput>>
  wait(timeoutMs?: number): Promise<Readonly<SandboxCommandTaskSnapshot>>
  extendTimeout(input?: Readonly<{
    additionalTimeoutMs?: number
    timeoutMs?: number
  }>): Promise<Readonly<SandboxCommandTaskSnapshot>>
  cancel(): Promise<Readonly<SandboxCommandTaskSnapshot>>
  background?(): Promise<Readonly<SandboxCommandTaskSnapshot>>
  input(data: string | Uint8Array): Promise<void>
}

function isBackgroundRuntimeCommandTask(task: RuntimeCommandTaskSnapshot) {
  return task.backgrounded === true
    && (task.status === 'backgrounded' || task.status === 'blocked')
}

export function resolveRuntimeCommandTaskForAgentControl(
  executionContext: ToolExecutionContext,
  workspaceRoot: string,
  input: Record<string, unknown>,
) {
  const sessionId = executionContext.sessionId?.trim()
  if (!sessionId) {
    return null
  }
  const taskId = optionalStringArg(input, ['taskId', 'task_id', 'id', 'taskHandle', 'task_handle'])
  const scopedTasks = listRuntimeCommandTasks({
    sessionId,
    workspacePath: workspaceRoot,
    limit: 80,
  })
  if (taskId) {
    return scopedTasks.find((task) => task.taskId === taskId)
      ?? null
  }
  return scopedTasks.find(isBackgroundRuntimeCommandTask)
    ?? null
}

export function summarizeRuntimeCommandTaskForAgent(task: RuntimeCommandTaskSnapshot) {
  const preview = projectRuntimeCommandOutputPreview({
    maxOutputPreviewBytes: task.maxOutputPreviewBytes,
    outputTail: task.outputTail,
    outputTailSourceTruncated: task.previewTruncated,
  })
  const summary = {
    command: task.command,
    status: task.status,
    backgrounded: task.backgrounded,
    durationMs: task.durationMs,
    timeoutMs: task.timeoutMs,
    foregroundTimeoutMs: task.foregroundTimeoutMs,
    stallWatchdogMs: task.stallWatchdogMs,
    outputBytes: task.outputBytes,
    outputLines: task.outputLines,
    outputTail: preview.outputTailPreview,
    maxOutputPreviewBytes: preview.maxOutputPreviewBytes,
    previewBytes: preview.outputPreviewBytes,
    previewTruncated: preview.outputPreviewTruncated,
    outputTruncated: task.outputTruncated === true,
    localEvidenceTruncated: task.localEvidenceTruncated === true,
    producedOutputBytes: task.producedOutputBytes,
    lastOutputAt: task.lastOutputAt,
    message: task.message,
    reasonCode: task.reasonCode,
    exitCode: task.exitCode,
    signal: task.signal,
  }
  return task.providerOutputPolicy === 'status-only'
    ? projectRuntimeCommandProviderStatusOnly(summary)
    : summary
}

export async function summarizeProviderNeutralCommandTaskForAgent(
  control: ProviderNeutralCommandTaskControl,
  afterOffset = 0,
) {
  const task = control.status()
  const output = await control.output(afterOffset)
  const preview = projectRuntimeCommandOutputPreview({
    maxOutputPreviewBytes: 4_000,
    outputTail: output.data,
    outputTailSourceTruncated: output.localEvidenceTruncated === true
      || afterOffset > 0
      || output.nextOffset < output.totalBytes,
  })
  const outcomeUnknown = task.status === 'orphaned_unconfirmed'
  const message = outcomeUnknown
    ? task.message?.includes('will not be replayed automatically')
      ? task.message
      : [task.message, OUTCOME_UNKNOWN_MESSAGE].filter(Boolean).join(' ')
    : task.message
  return withoutUndefined({
    taskId: task.taskId,
    description: task.description,
    status: task.status,
    createdAt: task.createdAt || undefined,
    finishedAt: task.finishedAt,
    timeoutMs: task.timeoutMs,
    exitCode: task.exitCode,
    terminationReason: task.terminationReason,
    error: task.error,
    reasonCode: task.reasonCode
      ?? (outcomeUnknown ? 'runtime_command_broker_outcome_unknown' : undefined),
    message,
    targetProcessSpawnState: task.targetProcessSpawnState
      ?? (outcomeUnknown ? 'unknown' : undefined),
    targetProcessFinalStateKnown: outcomeUnknown ? false : task.targetProcessFinalStateKnown,
    outputBytes: output.totalBytes,
    outputOffset: output.nextOffset,
    outputTail: preview.outputTailPreview,
    outputTailPreview: preview.outputTailPreview,
    maxOutputPreviewBytes: preview.maxOutputPreviewBytes,
    previewBytes: preview.outputPreviewBytes,
    previewTruncated: preview.outputPreviewTruncated,
    localEvidenceTruncated: output.localEvidenceTruncated,
    producedOutputBytes: output.producedOutputBytes,
    outputEncoding: output.outputEncoding,
  })
}

function commandStatusLifecycle(
  status: RuntimeCommandTaskSnapshot['status'] | ReturnType<ProviderNeutralCommandTaskControl['status']>['status'],
  exitCode?: number | null,
) {
  if (status === 'backgrounded' || status === 'running' || status === 'blocked') return 'running' as const
  if (status === 'orphaned_unconfirmed') return 'orphaned_unconfirmed' as const
  if (status === 'completed' && exitCode === 0) return 'completed' as const
  return 'failed' as const
}

function incrementalRuntimeCommandOutput(
  summary: Record<string, unknown>,
  totalBytes: number,
  afterOffset: number,
) {
  if (afterOffset >= totalBytes || typeof summary.outputTail !== 'string') return ''
  const tail = Buffer.from(summary.outputTail, 'utf8')
  const tailStartOffset = Math.max(0, totalBytes - tail.length)
  return tail.subarray(Math.max(0, afterOffset - tailStartOffset)).toString('utf8')
}

export function summarizeRuntimeCommandStatusForAgent(
  task: RuntimeCommandTaskSnapshot,
  afterOffset: number,
) {
  const summary = summarizeRuntimeCommandTaskForAgent(task) as Record<string, unknown>
  const nextOffset = Math.max(0, task.outputBytes)
  return withoutUndefined({
    ...summary,
    taskId: task.taskId,
    status: commandStatusLifecycle(task.status, task.exitCode),
    output: incrementalRuntimeCommandOutput(summary, nextOffset, afterOffset),
    nextOffset,
  })
}

export async function summarizeProviderNeutralCommandStatusForAgent(
  control: ProviderNeutralCommandTaskControl,
  afterOffset: number,
) {
  const summary = await summarizeProviderNeutralCommandTaskForAgent(control, afterOffset)
  const record = summary as Record<string, unknown>
  const output = typeof record.outputTail === 'string' ? record.outputTail : ''
  const nextOffset = typeof record.outputOffset === 'number' ? record.outputOffset : afterOffset
  return withoutUndefined({
    ...record,
    status: commandStatusLifecycle(
      control.status().status,
      typeof record.exitCode === 'number' || record.exitCode === null
        ? record.exitCode
        : undefined,
    ),
    output,
    nextOffset,
  })
}

export function waitForRuntimeCommandTaskForAgentControl(input: {
  executionContext: ToolExecutionContext
  workspaceRoot: string
  args: Record<string, unknown>
  taskId: string
  waitMs: number
  signal?: AbortSignal
}) {
  const current = resolveRuntimeCommandTaskForAgentControl(
    input.executionContext,
    input.workspaceRoot,
    { task_id: input.taskId },
  )
  if (
    input.waitMs <= 0
    || !current
    || (
      current.status !== 'running'
      && current.status !== 'backgrounded'
      && current.status !== 'blocked'
    )
  ) return Promise.resolve(current)
  return new Promise<RuntimeCommandTaskSnapshot | null>((resolve) => {
    let finished = false
    let unsubscribe: () => void = () => undefined
    let timer: NodeJS.Timeout | undefined
    const finish = (task?: RuntimeCommandTaskSnapshot | null) => {
      if (finished) return
      finished = true
      if (timer) clearTimeout(timer)
      unsubscribe()
      input.signal?.removeEventListener('abort', onAbort)
      resolve(task ?? resolveRuntimeCommandTaskForAgentControl(
        input.executionContext,
        input.workspaceRoot,
        { task_id: input.taskId },
      ))
    }
    const onAbort = () => finish()
    unsubscribe = subscribeRuntimeCommandTaskUpdates((task) => {
      if (
        task.taskId === input.taskId
        && task.status !== 'running'
        && task.status !== 'backgrounded'
        && task.status !== 'blocked'
      ) {
        finish(task)
      }
    })
    timer = setTimeout(() => finish(), input.waitMs)
    timer.unref?.()
    input.signal?.addEventListener('abort', onAbort, { once: true })
    if (input.signal?.aborted) onAbort()
  })
}

export function providerNeutralCommandControlFailure(error: unknown) {
  const candidate = error instanceof Error ? error.message : String(error)
  const reasonCode = /^[a-z][a-z0-9_.-]{2,127}$/.test(candidate)
    ? candidate
    : 'provider_neutral_command_task_control_failed'
  return Object.freeze({
    status: reasonCode === 'sandbox_command_timeout_extension_unavailable'
      ? 'unsupported'
      : 'failed',
    reasonCode,
    message: reasonCode === 'sandbox_command_timeout_extension_unavailable'
      ? 'This native command backend cannot extend an already-running deadline.'
      : 'The background command control request did not complete.',
  })
}
