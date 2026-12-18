// SPDX-License-Identifier: MPL-2.0
import { RUNTIME_COMMAND_MAX_TIMEOUT_MS } from './runtimeCommandLimits'

export const TASK_OUTPUT_DEFAULT_BLOCK = true
export const TASK_OUTPUT_DEFAULT_TIMEOUT_MS = 30_000
export const TASK_OUTPUT_MAX_TIMEOUT_MS = RUNTIME_COMMAND_MAX_TIMEOUT_MS

export const TASK_OUTPUT_MODEL_DESCRIPTION =
  'Read the current output and status of one background command by its opaque task ID. Set block to false to poll immediately, or leave block true to wait up to timeout milliseconds. Optional offset and limit (bytes) read retained output pages without restarting or extending the command.'

export interface TaskOutputInput {
  task_id: string
  block: boolean
  timeout: number
  offset?: number
  limit?: number
}

export type TaskOutputInputNormalization =
  | { status: 'normalized'; input: TaskOutputInput }
  | { status: 'rejected'; reasonCode: string; message: string }

const TASK_OUTPUT_INPUT_KEYS = new Set(['task_id', 'block', 'timeout', 'offset', 'limit'])

export function normalizeTaskOutputInput(value: unknown): TaskOutputInputNormalization {
  if (!isRecord(value)) {
    return rejected('task_output_input_invalid', 'Task output input must be an object.')
  }
  if (Object.keys(value).some((key) => value[key] !== undefined && !TASK_OUTPUT_INPUT_KEYS.has(key))) {
    return rejected(
      'task_output_additional_properties_rejected',
      'Task output input contains an unsupported field.',
    )
  }
  if (typeof value.task_id !== 'string' || value.task_id.trim().length === 0) {
    return rejected('task_output_task_id_invalid', 'Task ID must be a non-empty string.')
  }

  const block = value.block ?? TASK_OUTPUT_DEFAULT_BLOCK
  if (typeof block !== 'boolean') {
    return rejected('task_output_block_invalid', 'Task output block must be a boolean.')
  }

  const timeout = value.timeout ?? TASK_OUTPUT_DEFAULT_TIMEOUT_MS
  if (
    typeof timeout !== 'number'
    || !Number.isSafeInteger(timeout)
    || timeout < 0
    || timeout > TASK_OUTPUT_MAX_TIMEOUT_MS
  ) {
    return rejected(
      'task_output_timeout_invalid',
      `Task output timeout must be an integer from 0 to ${TASK_OUTPUT_MAX_TIMEOUT_MS} milliseconds.`,
    )
  }

  if (
    value.offset != null
    && (typeof value.offset !== 'number' || !Number.isSafeInteger(value.offset) || value.offset < 0)
  ) {
    return rejected('task_output_offset_invalid', 'Task output offset must be a non-negative safe integer.')
  }

  if (
    value.limit != null
    && (typeof value.limit !== 'number' || !Number.isSafeInteger(value.limit) || value.limit <= 0)
  ) {
    return rejected('task_output_limit_invalid', 'Task output limit must be a positive safe integer.')
  }

  return {
    status: 'normalized',
    input: {
      task_id: value.task_id,
      block,
      timeout,
      ...(value.offset != null ? { offset: value.offset } : {}),
      ...(value.limit != null ? { limit: value.limit } : {}),
    },
  }
}

export function createTaskOutputJsonSchema(): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      task_id: {
        type: 'string',
        minLength: 1,
        description: 'Opaque task ID returned by a backgrounded run_command call.',
      },
      block: {
        type: 'boolean',
        default: TASK_OUTPUT_DEFAULT_BLOCK,
        description: 'Wait for the task to reach a terminal state. Defaults to true.',
      },
      timeout: {
        type: 'integer',
        minimum: 0,
        maximum: TASK_OUTPUT_MAX_TIMEOUT_MS,
        default: TASK_OUTPUT_DEFAULT_TIMEOUT_MS,
        description: `Maximum wait in milliseconds when block is true. Defaults to ${TASK_OUTPUT_DEFAULT_TIMEOUT_MS}.`,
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
  }
}

function rejected(reasonCode: string, message: string): TaskOutputInputNormalization {
  return { status: 'rejected', reasonCode, message }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
