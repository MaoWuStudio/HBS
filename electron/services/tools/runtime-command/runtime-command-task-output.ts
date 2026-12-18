// SPDX-License-Identifier: MPL-2.0
import {
  normalizeTaskOutputInput,
  type TaskOutputInput,
} from '@shared/commands/taskOutputContract'

import type { ProviderNeutralCommandTaskControl } from './runtime-command-task-control-adapter'
import type {
  SandboxCommandTaskOutput,
  SandboxCommandTaskSnapshot,
} from './sandbox-command-task-manager'

/** Claude's compatibility surface caps a TaskOutput result page at 100k characters.
 * HBS applies the stricter byte page size before decoding at the Host boundary,
 * while exposing cursor fields so callers can page forward from byte 0 without loss. */
export const TASK_OUTPUT_MAX_RESULT_BYTES = 100_000

export type RuntimeCommandTaskOutputRetrievalStatus =
  | 'success'
  | 'timeout'
  | 'not_ready'
  | 'not_found'
  | 'invalid_input'

export type RuntimeCommandTaskOutputTaskStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'stopped'

export interface RuntimeCommandTaskOutputTask {
  readonly task_id: string
  readonly task_type: 'local_bash'
  readonly description: string
  readonly status: RuntimeCommandTaskOutputTaskStatus
  readonly output: string
  readonly exitCode?: number | null
  readonly reasonCode?: string
  readonly sourceStatus: SandboxCommandTaskSnapshot['status']
  readonly outputBytes: number
  readonly producedOutputBytes?: number
  readonly truncated: boolean
  readonly offset?: number
  readonly nextOffset?: number
  readonly hasMore?: boolean
  readonly totalBytes?: number
  readonly retainedBytes?: number
}

export interface RuntimeCommandTaskOutputData {
  readonly retrieval_status: RuntimeCommandTaskOutputRetrievalStatus
  readonly task: RuntimeCommandTaskOutputTask | null
  readonly reasonCode?: string
  readonly message?: string
}

export interface RuntimeCommandTaskOutputResult {
  readonly ok: boolean
  readonly data: RuntimeCommandTaskOutputData
}

function isRunning(snapshot: Readonly<SandboxCommandTaskSnapshot>) {
  return snapshot.status === 'running' || snapshot.status === 'backgrounded'
}

function taskStatus(
  snapshot: Readonly<SandboxCommandTaskSnapshot>,
): RuntimeCommandTaskOutputTaskStatus {
  if (snapshot.status === 'running' || snapshot.status === 'backgrounded') return 'running'
  if (snapshot.status === 'completed') {
    return snapshot.exitCode === 0 ? 'completed' : 'failed'
  }
  if (
    snapshot.status === 'killed'
    && (
      snapshot.terminationReason === 'aborted'
      || snapshot.terminationReason === 'cancelled'
      || snapshot.terminationReason === 'host_shutdown'
    )
  ) {
    return 'stopped'
  }
  return snapshot.status === 'orphaned_unconfirmed' || snapshot.status === 'lost'
    ? 'stopped'
    : 'failed'
}

function safeReasonCode(value: string | undefined) {
  return value && /^[a-z][a-z0-9_.-]{2,127}$/.test(value)
    ? value
    : undefined
}

async function readBoundedTaskOutput(
  control: ProviderNeutralCommandTaskControl,
  snapshot: Readonly<SandboxCommandTaskSnapshot>,
  input: Readonly<TaskOutputInput>,
): Promise<Readonly<{
  output: Readonly<SandboxCommandTaskOutput>
  requestedOffset: number
  pageLimit: number
  explicitPaging: boolean
}>> {
  const observedBytes = typeof snapshot.outputBytes === 'number'
    && Number.isSafeInteger(snapshot.outputBytes)
    && snapshot.outputBytes >= 0
    ? snapshot.outputBytes
    : 0
  const explicitPaging = input.offset !== undefined || input.limit !== undefined
  const pageLimit = input.limit !== undefined
    ? Math.max(1, Math.trunc(input.limit))
    : TASK_OUTPUT_MAX_RESULT_BYTES
  const requestedOffset = explicitPaging
    ? Math.max(0, Math.trunc(input.offset ?? 0))
    : Math.max(0, observedBytes - pageLimit)
  const output = await control.output(requestedOffset, pageLimit)
  return Object.freeze({
    output,
    requestedOffset,
    pageLimit,
    explicitPaging,
  })
}

function taskProjection(
  snapshot: Readonly<SandboxCommandTaskSnapshot>,
  paged: Readonly<{
    output: Readonly<SandboxCommandTaskOutput>
    requestedOffset: number
    pageLimit: number
    explicitPaging: boolean
  }>,
): RuntimeCommandTaskOutputTask {
  const { output, requestedOffset, pageLimit, explicitPaging } = paged
  const reasonCode = safeReasonCode(snapshot.reasonCode)
  const actualOffset = Math.min(requestedOffset, output.totalBytes)
  const hasMore = output.nextOffset < output.totalBytes
  const multiPage = explicitPaging
    || actualOffset > 0
    || hasMore
    || output.totalBytes > pageLimit
    || output.localEvidenceTruncated === true
  const truncated = output.localEvidenceTruncated === true
    || hasMore
    || actualOffset > 0
    || output.totalBytes > pageLimit
  return Object.freeze({
    task_id: snapshot.taskId,
    task_type: 'local_bash' as const,
    description: snapshot.description ?? 'Background shell command',
    status: taskStatus(snapshot),
    output: output.data,
    ...(snapshot.exitCode !== undefined ? { exitCode: snapshot.exitCode } : {}),
    ...(reasonCode ? { reasonCode } : {}),
    sourceStatus: snapshot.status,
    outputBytes: output.totalBytes,
    ...(typeof output.producedOutputBytes === 'number'
      ? { producedOutputBytes: output.producedOutputBytes }
      : {}),
    truncated,
    ...(multiPage
      ? {
          offset: actualOffset,
          nextOffset: output.nextOffset,
          hasMore,
          totalBytes: typeof output.producedOutputBytes === 'number'
            ? output.producedOutputBytes
            : output.totalBytes,
          retainedBytes: output.totalBytes,
        }
      : {}),
  })
}

function invalidInputResult(
  reasonCode: string,
  message: string,
): RuntimeCommandTaskOutputResult {
  return Object.freeze({
    ok: false,
    data: Object.freeze({
      retrieval_status: 'invalid_input' as const,
      task: null,
      reasonCode,
      message,
    }),
  })
}

function observationAborted() {
  const error = new Error('task_output_observation_aborted')
  error.name = 'AbortError'
  return error
}

async function waitForTaskObservation(
  control: ProviderNeutralCommandTaskControl,
  timeoutMs: number,
  signal: AbortSignal | undefined,
) {
  if (!signal) return await control.wait(timeoutMs)
  if (signal.aborted) throw observationAborted()

  return await new Promise<Readonly<SandboxCommandTaskSnapshot>>((resolve, reject) => {
    let settled = false
    const finish = (
      outcome: 'resolved' | 'rejected',
      value: Readonly<SandboxCommandTaskSnapshot> | unknown,
    ) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      if (outcome === 'resolved') {
        resolve(value as Readonly<SandboxCommandTaskSnapshot>)
      } else {
        reject(value)
      }
    }
    const onAbort = () => finish('rejected', observationAborted())
    signal.addEventListener('abort', onAbort, { once: true })
    void control.wait(timeoutMs).then(
      (snapshot) => finish('resolved', snapshot),
      (error) => finish('rejected', error),
    )
    if (signal.aborted) onAbort()
  })
}

/**
 * Observes one already-running Provider-neutral command task.
 *
 * The caller supplies a control already rebound to the current Host
 * session/workspace. This function never starts, cancels, extends, or retries a
 * command and therefore cannot consume the launch authority a second time.
 */
export async function executeRuntimeCommandTaskOutput(input: Readonly<{
  args: unknown
  control?: ProviderNeutralCommandTaskControl
  resolveControl?: (taskId: string) => ProviderNeutralCommandTaskControl | undefined
  acknowledgeTerminal?: (taskId: string) => void
  signal?: AbortSignal
}>): Promise<RuntimeCommandTaskOutputResult> {
  const normalized = normalizeTaskOutputInput(input.args)
  if (normalized.status === 'rejected') {
    return invalidInputResult(normalized.reasonCode, normalized.message)
  }
  if (!normalized.input.task_id.trim()) {
    return invalidInputResult('task_output_task_id_invalid', 'Task ID must not be empty.')
  }

  const requestedTaskId = normalized.input.task_id.trim()
  const control = input.control
    ? input.control.taskId === requestedTaskId ? input.control : undefined
    : input.resolveControl?.(requestedTaskId)
  return await observeRuntimeCommandTaskOutput(
    normalized.input,
    control,
    input.acknowledgeTerminal,
    input.signal,
  )
}

async function observeRuntimeCommandTaskOutput(
  input: Readonly<TaskOutputInput>,
  control: ProviderNeutralCommandTaskControl | undefined,
  acknowledgeTerminal: ((taskId: string) => void) | undefined,
  signal: AbortSignal | undefined,
): Promise<RuntimeCommandTaskOutputResult> {
  if (!control) {
    return Object.freeze({
      ok: false,
      data: Object.freeze({
        retrieval_status: 'not_found' as const,
        task: null,
        reasonCode: 'task_output_task_not_found',
        message: 'No background command task was found for this session.',
      }),
    })
  }

  let snapshot = control.status()
  if (snapshot.status === 'lost') {
    return Object.freeze({
      ok: false,
      data: Object.freeze({
        retrieval_status: 'not_found' as const,
        task: null,
        reasonCode: 'task_output_task_not_found',
        message: 'No background command task was found for this session.',
      }),
    })
  }

  if (input.block && isRunning(snapshot)) {
    snapshot = await waitForTaskObservation(control, input.timeout, signal)
    if (snapshot.status === 'lost') {
      return Object.freeze({
        ok: false,
        data: Object.freeze({
          retrieval_status: 'not_found' as const,
          task: null,
          reasonCode: 'task_output_task_not_found',
          message: 'No background command task was found for this session.',
        }),
      })
    }
  }

  if (!isRunning(snapshot)) {
    // A terminal status can become visible a few microtasks before the manager
    // finishes its output/manifest/notification side effects. Joining wait(0)
    // makes TaskOutput's success the authoritative observation of that same
    // completed task, rather than racing a duplicate auto-resume notification.
    snapshot = await control.wait(0)
  }

  const paged = await readBoundedTaskOutput(control, snapshot, input)
  const task = taskProjection(snapshot, paged)
  const retrievalStatus = isRunning(snapshot)
    ? input.block ? 'timeout' : 'not_ready'
    : 'success'
  if (retrievalStatus === 'success') acknowledgeTerminal?.(snapshot.taskId)
  return Object.freeze({
    ok: true,
    data: Object.freeze({
      retrieval_status: retrievalStatus,
      task,
    }),
  })
}
