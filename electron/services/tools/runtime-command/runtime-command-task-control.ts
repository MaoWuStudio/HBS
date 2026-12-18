// SPDX-License-Identifier: MPL-2.0
import { RuntimeCommandBrokerChildAdapterError } from './runtime-command-broker-child-adapter'
import path from 'node:path'
import {
  countLogLineBreaks,
  estimateVisibleLineCount,
  runtimeCommandLogSize,
  runtimeCommandLogTargets,
  type RuntimeCommandLogTarget,
  writeLogLine,
} from './runtime-command-task-log'
import {
  TERMINATION_CONFIRMED_MESSAGE,
  TERMINATION_REQUEST_PENDING_MESSAGE,
  isTerminalTaskStatus,
  normalizeOptionalString,
  now,
} from './runtime-command-task-policy'
import {
  patchRuntimeCommandTask,
  pendingRuntimeCommandTaskInputWrites,
  runtimeCommandBackgrounders,
  runtimeCommandCancellationControllers,
  runtimeCommandProcesses,
  runtimeCommandTasks,
  runtimeCommandTimeoutExtenders,
} from './runtime-command-task-registry'
import type {
  RuntimeCommandCancellationController,
  RuntimeCommandTaskControlErrorCode,
  RuntimeCommandTaskControlInput,
  RuntimeCommandTaskControlResult,
  RuntimeCommandTaskExtendInput,
  RuntimeCommandTaskSnapshot,
  RuntimeCommandTaskStatus,
  RuntimeCommandTaskWriteInput,
} from './runtime-command-task-contracts'

function resolveTaskControlLogTarget(task: RuntimeCommandTaskSnapshot): RuntimeCommandLogTarget | null {
  const existing = runtimeCommandLogTargets.get(task.taskId)
  if (existing) return existing
  // Synchronous control IPC must never initialize a new ACL/evidence authority.
  // The live runner or recovery attachment owns that bounded async barrier.
  return null
}

function writeRuntimeCommandTaskControlLog(
  task: RuntimeCommandTaskSnapshot,
  text: string,
): RuntimeCommandLogTarget | null {
  try {
    const target = resolveTaskControlLogTarget(task)
    if (!target) return null
    writeLogLine(target, text)
    return target
  } catch {
    // Control authority (especially termination) must remain usable when the
    // workspace lease is revoked, but no unproven log write may occur.
    return null
  }
}

function findRuntimeCommandTaskForControl(
  taskId: string,
  input: RuntimeCommandTaskControlInput,
) {
  const task = runtimeCommandTasks.find((item) => item.taskId === taskId)
  if (!task) {
    return undefined
  }

  if (input.sessionId !== undefined) {
    const expectedSessionId = normalizeOptionalString(input.sessionId)
    if (!expectedSessionId || task.sessionId !== expectedSessionId) {
      return undefined
    }
  }

  if (input.workspacePath !== undefined) {
    const expectedWorkspacePath = normalizeOptionalString(input.workspacePath)
    if (!expectedWorkspacePath) return undefined
    const normalizedExpected = path.resolve(expectedWorkspacePath)
    const normalizedActual = path.resolve(task.workspacePath)
    if (process.platform === 'win32'
      ? normalizedActual.toLocaleLowerCase() !== normalizedExpected.toLocaleLowerCase()
      : normalizedActual !== normalizedExpected) {
      return undefined
    }
  }

  return task
}

export function abortRuntimeCommandTask(input: RuntimeCommandTaskControlInput): RuntimeCommandTaskControlResult {
  const taskId = normalizeOptionalString(input.taskId)
  if (!taskId) {
    return {
      ok: false,
      status: 'not_found',
      message: 'Runtime command task id is required.',
    }
  }

  const task = findRuntimeCommandTaskForControl(taskId, input)
  if (!task) {
    return {
      ok: false,
      status: 'not_found',
      message: `Runtime command task not found: ${taskId}`,
    }
  }
  const cancellationController = runtimeCommandCancellationControllers.get(taskId)
  if (isTerminalTaskStatus(task.status) && !cancellationController) {
    return {
      ok: false,
      status: 'not_running',
      task: { ...task },
      message: `Runtime command task is already ${task.status}.`,
    }
  }

  if (!cancellationController) {
    return {
      ok: false,
      status: 'not_running',
      task: { ...task },
      message: `Runtime command task cancellation target is no longer attached: ${taskId}`,
    }
  }

  const reason = normalizeOptionalString(input.reason) ?? 'Command aborted by user.'
  const message = reason
  const abortLogLine = `\n[${now()}] ${message}\n`
  writeRuntimeCommandTaskControlLog(task, abortLogLine)
  cancellationController.request('manual_abort', message, false)

  const updated = runtimeCommandTasks.find((item) => item.taskId === taskId)
  const terminationConfirmed = Boolean(
    updated
    && isTerminalTaskStatus(updated.status)
    && updated.treeTerminationState === 'confirmed',
  )
  return {
    ok: true,
    status: updated?.status ?? task.status,
    task: updated ? { ...updated } : { ...task, cancellationRequested: true, message },
    message: terminationConfirmed
      ? TERMINATION_CONFIRMED_MESSAGE
      : TERMINATION_REQUEST_PENDING_MESSAGE,
  }
}

export function hardKillRuntimeCommandTask(input: RuntimeCommandTaskControlInput): RuntimeCommandTaskControlResult {
  const taskId = normalizeOptionalString(input.taskId)
  if (!taskId) {
    return {
      ok: false,
      status: 'not_found',
      message: 'Runtime command task id is required.',
    }
  }

  const task = findRuntimeCommandTaskForControl(taskId, input)
  if (!task) {
    return {
      ok: false,
      status: 'not_found',
      message: `Runtime command task not found: ${taskId}`,
    }
  }
  const cancellationController = runtimeCommandCancellationControllers.get(taskId)
  if (isTerminalTaskStatus(task.status) && !cancellationController) {
    return {
      ok: false,
      status: 'not_running',
      task: { ...task },
      message: `Runtime command task is already ${task.status}.`,
    }
  }

  if (!cancellationController) {
    return {
      ok: false,
      status: 'not_running',
      task: { ...task },
      message: `Runtime command task cancellation target is no longer attached: ${taskId}`,
    }
  }

  const message = normalizeOptionalString(input.reason) ?? 'Command force killed by user.'
  const killLogLine = `\n[${now()}] ${message}\n`
  writeRuntimeCommandTaskControlLog(task, killLogLine)
  cancellationController.request('manual_hard_kill', message, true)

  const updated = runtimeCommandTasks.find((item) => item.taskId === taskId)
  const terminationConfirmed = Boolean(
    updated
    && isTerminalTaskStatus(updated.status)
    && updated.treeTerminationState === 'confirmed',
  )
  return {
    ok: true,
    status: updated?.status ?? task.status,
    task: updated ? { ...updated } : { ...task, cancellationRequested: true, message },
    message: terminationConfirmed
      ? TERMINATION_CONFIRMED_MESSAGE
      : TERMINATION_REQUEST_PENDING_MESSAGE,
  }
}

export async function writeRuntimeCommandTaskInput(
  input: RuntimeCommandTaskWriteInput,
): Promise<RuntimeCommandTaskControlResult> {
  const taskId = normalizeOptionalString(input.taskId)
  if (!taskId) {
    return {
      ok: false,
      status: 'not_found',
      errorCode: 'runtime_command_task_id_required',
      message: 'Runtime command task id is required.',
    }
  }

  const task = findRuntimeCommandTaskForControl(taskId, input)
  if (!task) {
    return {
      ok: false,
      status: 'not_found',
      errorCode: 'runtime_command_task_not_found',
      message: `Runtime command task not found: ${taskId}`,
    }
  }
  if (isTerminalTaskStatus(task.status)) {
    return {
      ok: false,
      status: 'not_running',
      errorCode: 'runtime_command_task_not_running',
      task: { ...task },
      message: `Runtime command task is already ${task.status}.`,
    }
  }

  const child = runtimeCommandProcesses.get(taskId)
  if (!child || child.stdin.destroyed || child.stdin.writableEnded) {
    return {
      ok: false,
      status: 'not_running',
      errorCode: 'runtime_command_task_stdin_unavailable',
      task: { ...task },
      message: `Runtime command task stdin is not writable: ${taskId}`,
    }
  }

  const rawInput = typeof input.input === 'string' ? input.input : ''
  if (!rawInput) {
    return {
      ok: false,
      status: task.status,
      errorCode: 'runtime_command_task_input_empty',
      task: { ...task },
      message: 'Runtime command task input cannot be empty.',
    }
  }

  const payload = input.appendNewline === false ? rawInput : `${rawInput}\n`
  if (pendingRuntimeCommandTaskInputWrites.has(taskId)) {
    return {
      ok: false,
      status: task.status,
      errorCode: 'runtime_command_task_stdin_queue_full',
      task: { ...task },
      message: `Runtime command task stdin already has an unacknowledged write: ${taskId}`,
    }
  }

  pendingRuntimeCommandTaskInputWrites.add(taskId)
  try {
    await new Promise<void>((resolve, reject) => {
      try {
        child.stdin.write(payload, 'utf8', (error?: Error | null) => {
          if (error) reject(error)
          else resolve()
        })
      } catch (error) {
        reject(error)
      }
    })
  } catch (error) {
    const current = runtimeCommandTasks.find((item) => item.taskId === taskId)
    const terminal = Boolean(current && isTerminalTaskStatus(current.status))
    return {
      ok: false,
      status: terminal ? 'not_running' : (current?.status ?? task.status),
      errorCode: terminal
        ? 'runtime_command_task_not_running'
        : runtimeCommandTaskInputWriteErrorCode(error),
      task: current ? { ...current } : { ...task },
      message: terminal
        ? `Runtime command task is already ${current!.status}.`
        : `Runtime command task stdin write was not acknowledged: ${taskId}`,
    }
  } finally {
    pendingRuntimeCommandTaskInputWrites.delete(taskId)
  }

  const acknowledgedTask = runtimeCommandTasks.find((item) => item.taskId === taskId)
  if (
    !acknowledgedTask
    || isTerminalTaskStatus(acknowledgedTask.status)
    || runtimeCommandProcesses.get(taskId) !== child
    || child.stdin.destroyed
    || child.stdin.writableEnded
  ) {
    const terminal = Boolean(acknowledgedTask && isTerminalTaskStatus(acknowledgedTask.status))
    return {
      ok: false,
      status: terminal ? 'not_running' : (acknowledgedTask?.status ?? 'not_running'),
      errorCode: terminal
        ? 'runtime_command_task_not_running'
        : 'runtime_command_task_stdin_unavailable',
      task: acknowledgedTask ? { ...acknowledgedTask } : { ...task },
      message: terminal
        ? `Runtime command task is already ${acknowledgedTask!.status}.`
        : `Runtime command task stdin authority changed before acknowledgement: ${taskId}`,
    }
  }
  const writtenAt = now()
  const logLine = `\n[${writtenAt}] stdin input written (${payload.length} chars).\n`
  const controlLogTarget = writeRuntimeCommandTaskControlLog(acknowledgedTask, logLine)
  const status: RuntimeCommandTaskStatus = acknowledgedTask.status === 'blocked'
    ? (acknowledgedTask.backgrounded ? 'backgrounded' : 'running')
    : acknowledgedTask.status
  patchRuntimeCommandTask(taskId, {
    status,
    durationMs: Math.max(0, Date.parse(writtenAt) - Date.parse(acknowledgedTask.startedAt)),
    message: 'Runtime command task stdin input was written.',
    outputBytes: controlLogTarget
      ? runtimeCommandLogSize(controlLogTarget)
      : acknowledgedTask.outputBytes,
    outputLines: (acknowledgedTask.outputLines ?? estimateVisibleLineCount(acknowledgedTask.outputTail))
      + countLogLineBreaks(logLine),
  })

  const updated = runtimeCommandTasks.find((item) => item.taskId === taskId)
  return {
    ok: true,
    status,
    task: updated ? { ...updated } : { ...acknowledgedTask, status },
    message: 'Runtime command task stdin input was written.',
  }
}

function runtimeCommandTaskInputWriteErrorCode(error: unknown): RuntimeCommandTaskControlErrorCode {
  if (error instanceof RuntimeCommandBrokerChildAdapterError) {
    if (error.brokerErrorCode) return error.brokerErrorCode
    if (
      error.code === 'runtime_command_execution_attachment_unavailable'
      || error.code === 'runtime_command_execution_supervisor_unavailable'
    ) return error.code
  }
  const code = error && typeof error === 'object' && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined
  if (code === 'ERR_STREAM_DESTROYED' || code === 'ERR_STREAM_WRITE_AFTER_END') {
    return 'runtime_command_task_stdin_unavailable'
  }
  return 'runtime_command_task_stdin_write_failed'
}

export async function backgroundRuntimeCommandTask(
  input: RuntimeCommandTaskControlInput,
): Promise<RuntimeCommandTaskControlResult> {
  const taskId = normalizeOptionalString(input.taskId)
  if (!taskId) {
    return {
      ok: false,
      status: 'not_found',
      message: 'Runtime command task id is required.',
    }
  }

  const task = findRuntimeCommandTaskForControl(taskId, input)
  if (!task) {
    return {
      ok: false,
      status: 'not_found',
      message: `Runtime command task not found: ${taskId}`,
    }
  }
  if (isTerminalTaskStatus(task.status)) {
    return {
      ok: false,
      status: 'not_running',
      task: { ...task },
      message: `Runtime command task is already ${task.status}.`,
    }
  }
  if (task.backgrounded || task.status === 'backgrounded' || task.status === 'blocked') {
    return {
      ok: true,
      status: task.status,
      task: { ...task },
      message: task.message ?? `Runtime command task is already ${task.status}.`,
    }
  }

  const backgrounder = runtimeCommandBackgrounders.get(taskId)
  if (!backgrounder) {
    return {
      ok: false,
      status: 'not_running',
      task: { ...task },
      message: `Runtime command task cannot be moved to background: ${taskId}`,
    }
  }

  const updated = await backgrounder(normalizeOptionalString(input.reason))
  return {
    ok: Boolean(updated),
    status: updated?.status ?? 'not_running',
    ...(updated ? { task: { ...updated } } : { task: { ...task } }),
    message: updated?.message ?? `Runtime command task cannot be moved to background: ${taskId}`,
  }
}

export async function extendRuntimeCommandTaskTimeout(
  input: RuntimeCommandTaskExtendInput,
): Promise<RuntimeCommandTaskControlResult> {
  const taskId = normalizeOptionalString(input.taskId)
  if (!taskId) {
    return {
      ok: false,
      status: 'not_found',
      message: 'Runtime command task id is required.',
    }
  }

  const task = findRuntimeCommandTaskForControl(taskId, input)
  if (!task) {
    return {
      ok: false,
      status: 'not_found',
      message: `Runtime command task not found: ${taskId}`,
    }
  }
  if (isTerminalTaskStatus(task.status)) {
    return {
      ok: false,
      status: 'not_running',
      task: { ...task },
      message: `Runtime command task is already ${task.status}.`,
    }
  }
  if (
    task.backgrounded !== true
    || (task.status !== 'backgrounded' && task.status !== 'blocked')
  ) {
    return {
      ok: false,
      status: 'not_running',
      errorCode: 'runtime_command_task_not_running',
      task: { ...task },
      message: `Runtime command task is not durably background-owned: ${taskId}`,
    }
  }

  const extender = runtimeCommandTimeoutExtenders.get(taskId)
  if (!extender) {
    return {
      ok: false,
      status: 'not_running',
      errorCode: 'runtime_command_task_stdin_unavailable',
      task: { ...task },
      message: `Runtime command task timeout is no longer attached: ${taskId}`,
    }
  }

  return extender(input)
}
